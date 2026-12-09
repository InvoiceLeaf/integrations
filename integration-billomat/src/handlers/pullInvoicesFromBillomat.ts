import type {
  IntegrationContext,
  IntegrationHandler,
  ScheduleInput,
  StructuredLineItemInput,
  StructuredTaxItemInput,
} from '@invoiceleaf/integration-sdk';
import { firstFinite, toBoundedInt, toDateOnly, toErrorMessage, trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { BillomatIntegrationConfig, BillomatSyncState, InvoiceImportResult, SyncFailure } from '../types.js';
import type {
  BillomatClient,
  BillomatInvoice,
  BillomatInvoiceItem,
  BillomatPayment,
  BillomatTax,
} from '../billomat/client.js';
import { BillomatApiError } from '../billomat/client.js';
import { createBillomatClient, SYSTEM } from '../billomat/connection.js';
import { asArray, isRecord, subtractDecimals, toDecimalString } from '../billomat/values.js';

const ENTITY_INVOICE = 'invoice';
const ENTITY_COMPANY = 'company';
const ENTITY_PAYMENT = 'payment';
const SYNC_STATE_KEY = 'billomat:invoiceSync';
const DEFAULT_LOOKBACK_DAYS = 90;
/**
 * Billomat filters invoices and payments by their own date only, not by when
 * they changed. Each run therefore reads this many days before the last
 * complete run, so an invoice finalized or a payment entered some days after
 * its date is still found.
 */
const RESCAN_DAYS = 30;
/** Allowance for clock differences when comparing Billomat timestamps with the last complete run. */
const CLOCK_MARGIN_MS = 60 * 60 * 1000;
const MAX_IMPORTS_PER_RUN = 25;
/**
 * Billomat allows a fixed number of requests per 15 minutes, shared by every
 * app on the account. The import stops when fewer than this are left.
 */
const RATE_LIMIT_RESERVE = 20;
const IMPORTED_STATUSES = ['OPEN', 'OVERDUE', 'PAID'];
/** Payment types that settle an invoice without money being paid. */
const NON_CASH_PAYMENT_TYPES = new Set(['INVOICE_CORRECTION', 'CREDIT_NOTE']);
const MAX_REPORTED_FAILURES = 25;
/** Length of the line item name column in InvoiceLeaf. */
const MAX_ITEM_NAME_LENGTH = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

type Context = IntegrationContext<BillomatIntegrationConfig>;

export const pullInvoicesFromBillomat: IntegrationHandler<
  ScheduleInput,
  InvoiceImportResult,
  BillomatIntegrationConfig
> = async (_input, context: Context): Promise<InvoiceImportResult> => {
  const startedAt = new Date().toISOString();
  const failures: SyncFailure[] = [];

  const result: Omit<InvoiceImportResult, 'success' | 'message' | 'error'> = {
    startedAt,
    completedAt: startedAt,
    processed: 0,
    imported: 0,
    skipped: 0,
    failed: 0,
    paymentsRecorded: 0,
    failures,
    checkpointUpdated: false,
  };

  const recordFailure = (externalId: string, error: unknown): void => {
    result.failed += 1;
    if (failures.length < MAX_REPORTED_FAILURES) {
      failures.push({ externalId, reason: toErrorMessage(error) });
    }
    context.logger.error('Billomat import failed', { externalId, error: toErrorMessage(error) });
  };

  try {
    const client = await createBillomatClient(context);
    const lookbackDays = toBoundedInt(context.config.initialSyncLookbackDays, DEFAULT_LOOKBACK_DAYS, 1, 730);

    const lastCompleteRunAt = await readLastCompleteRun(context);
    const from = toIsoDate(
      lastCompleteRunAt === undefined ? Date.now() - lookbackDays * DAY_MS : lastCompleteRunAt - RESCAN_DAYS * DAY_MS
    );
    // Records that have not changed since before the last complete run were
    // handled by that run and need no lookups.
    const changedSince = lastCompleteRunAt === undefined ? undefined : lastCompleteRunAt - CLOCK_MARGIN_MS;
    const isChanged = (timestamp: string | undefined): boolean =>
      changedSince === undefined || !(Date.parse(timestamp ?? '') < changedSince);

    let complete = true;

    const invoices = await client.listInvoices({ from, status: IMPORTED_STATUSES.join(',') });
    for (const invoice of invoices) {
      if (!isChanged(invoice.updated)) {
        continue;
      }
      if (result.imported >= MAX_IMPORTS_PER_RUN || quotaLow(client)) {
        context.logger.info('Stopping the Billomat import for this run; the rest follows in the next run.', {
          imported: result.imported,
          rateLimitRemaining: client.rateLimitRemaining ?? null,
        });
        complete = false;
        break;
      }
      result.processed += 1;
      if (!isImportable(invoice)) {
        result.skipped += 1;
        continue;
      }
      try {
        const existing = await context.mappings.findByExternal({
          system: SYSTEM,
          entity: ENTITY_INVOICE,
          externalId: invoice.id,
        });
        if (existing?.localId) {
          result.skipped += 1;
          continue;
        }
        result.paymentsRecorded += await importInvoice(context, client, invoice);
        result.imported += 1;
      } catch (error) {
        complete = false;
        recordFailure(invoice.id, error);
      }
    }

    // Payments entered for invoices that were imported in earlier runs.
    const payments = await client.listPayments({ from });
    for (const payment of payments) {
      if (!isChanged(payment.created)) {
        continue;
      }
      try {
        if (await recordPaymentForImportedInvoice(context, payment)) {
          result.paymentsRecorded += 1;
        }
      } catch (error) {
        complete = false;
        recordFailure(`payment:${payment.id}`, error);
      }
    }

    if (complete) {
      try {
        await context.state.set<BillomatSyncState>(SYNC_STATE_KEY, { lastCompleteRunAt: startedAt });
        result.checkpointUpdated = true;
      } catch (stateError) {
        context.logger.warn('Could not store the Billomat sync checkpoint.', {
          key: SYNC_STATE_KEY,
          error: toErrorMessage(stateError),
        });
      }
    }

    const summary = `Imported ${result.imported} Billomat invoice(s) and recorded ${result.paymentsRecorded} payment(s)`;
    return {
      ...result,
      completedAt: new Date().toISOString(),
      success: result.failed === 0,
      message:
        result.failed > 0
          ? `${summary} with ${result.failed} failure(s).`
          : complete
            ? `${summary}.`
            : `${summary}. More invoices follow in the next run.`,
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('Billomat import run failed', { error: message });
    return {
      ...result,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

/** Finalized outgoing invoices: not drafts, not canceled, not correction invoices. */
function isImportable(invoice: BillomatInvoice): boolean {
  return IMPORTED_STATUSES.includes((invoice.status ?? '').toUpperCase()) && !trimToUndefined(invoice.invoice_id);
}

function quotaLow(client: BillomatClient): boolean {
  return client.rateLimitRemaining !== undefined && client.rateLimitRemaining < RATE_LIMIT_RESERVE;
}

async function readLastCompleteRun(context: Context): Promise<number | undefined> {
  try {
    const state = await context.state.get<BillomatSyncState>(SYNC_STATE_KEY);
    const time = state ? Date.parse(state.lastCompleteRunAt) : Number.NaN;
    return Number.isNaN(time) ? undefined : time;
  } catch (stateError) {
    context.logger.warn('Could not read the Billomat sync checkpoint; using the initial lookback window.', {
      key: SYNC_STATE_KEY,
      error: toErrorMessage(stateError),
    });
    return undefined;
  }
}

/** Import one invoice as a structured document. Returns the number of payments recorded. */
async function importInvoice(context: Context, client: BillomatClient, invoice: BillomatInvoice): Promise<number> {
  const currency = (trimToUndefined(invoice.currency_code) ?? 'EUR').toUpperCase();
  const invoiceNumber = trimToUndefined(invoice.invoice_number);
  const receiverId = await resolveReceiverCompanyId(context, client, invoice);
  const lineItems = buildLineItems(await client.listInvoiceItems(invoice.id), invoice);
  const taxItems = buildTaxItems(invoice.taxes);

  // The PDF is attached as the original file when it can be downloaded; a
  // failed download imports the document without a file. Only an exhausted
  // rate limit fails the import, so the invoice is retried with its PDF.
  let contentBase64: string | undefined;
  try {
    contentBase64 = await client.downloadInvoicePdf(invoice.id);
  } catch (pdfError) {
    if (pdfError instanceof BillomatApiError && pdfError.status === 429) {
      throw pdfError;
    }
    context.logger.warn('Billomat invoice PDF download failed; importing without the file.', {
      invoiceId: invoice.id,
      error: toErrorMessage(pdfError),
    });
  }

  const netAmount = toDecimalString(invoice.total_net);
  const totalAmount = toDecimalString(invoice.total_gross);
  const importResult = await context.data.createStructuredDocument({
    source: SYSTEM,
    externalRef: `billomat:invoice:${invoice.id}`,
    description: trimToUndefined(invoice.label) ?? `Imported from Billomat invoice ${invoiceNumber ?? invoice.id}`,
    invoiceId: invoiceNumber,
    invoiceDate: toDateOnly(invoice.date),
    dueDate: toDateOnly(invoice.due_date),
    currency,
    accountingType: 'RECEIVABLE',
    receiverId,
    netAmount,
    taxAmount: netAmount && totalAmount ? subtractDecimals(totalAmount, netAmount) : undefined,
    totalAmount,
    amountDue: toDecimalString(invoice.open_amount),
    lineItems: lineItems.length > 0 ? lineItems : undefined,
    taxItems: taxItems.length > 0 ? taxItems : undefined,
    fileName: contentBase64 ? `${invoiceNumber ?? `billomat-${invoice.id}`}.pdf` : undefined,
    contentType: contentBase64 ? 'application/pdf' : undefined,
    contentBase64,
  });

  // Payments are recorded before the invoice mapping is stored: when this
  // fails, the next run imports the invoice again (createStructuredDocument
  // dedupes on externalRef) and retries the payments.
  let paymentsRecorded = 0;
  if ((firstFinite(invoice.paid_amount) ?? 0) > 0) {
    for (const payment of await client.listPayments({ invoiceId: invoice.id })) {
      if (await recordPayment(context, payment, importResult.documentId, currency)) {
        paymentsRecorded += 1;
      }
    }
  }

  const status = (invoice.status ?? '').toUpperCase();
  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    localId: importResult.documentId,
    externalId: invoice.id,
    metadata: {
      direction: 'inbound',
      invoiceNumber: invoiceNumber ?? null,
      billomatStatus: status || null,
      clientId: trimToUndefined(invoice.client_id) ?? null,
      currency,
      duplicate: importResult.duplicate,
    },
  });

  await context.data.patchDocumentIntegrationMeta({
    documentId: importResult.documentId,
    system: SYSTEM,
    externalId: invoice.id,
    status: 'synced',
    lastSyncedAt: new Date().toISOString(),
    metadata: {
      billomatInvoiceId: invoice.id,
      invoiceNumber: invoiceNumber ?? null,
      billomatStatus: status || null,
      direction: 'inbound',
      duplicate: importResult.duplicate,
    },
  });

  return paymentsRecorded;
}

function buildLineItems(items: BillomatInvoiceItem[], invoice: BillomatInvoice): StructuredLineItemInput[] {
  // On invoices with gross prices the unit price includes tax, so it is left out.
  const grossPrices = (invoice.net_gross ?? '').toUpperCase() === 'GROSS';
  return items.map((item) => {
    const netAmount = toDecimalString(item.total_net);
    const totalAmount = toDecimalString(item.total_gross);
    return {
      name: (trimToUndefined(item.title) ?? trimToUndefined(item.description) ?? `Billomat item ${item.id}`).slice(
        0,
        MAX_ITEM_NAME_LENGTH
      ),
      quantity: toDecimalString(item.quantity),
      unitAmount: grossPrices ? undefined : toDecimalString(item.unit_price),
      taxPercentage: toDecimalString(item.tax_rate),
      netAmount,
      taxAmount: netAmount && totalAmount ? subtractDecimals(totalAmount, netAmount) : undefined,
      totalAmount,
    };
  });
}

function buildTaxItems(taxes: unknown): StructuredTaxItemInput[] {
  return asArray<BillomatTax>(isRecord(taxes) ? taxes.tax : undefined).map((tax) => ({
    name: trimToUndefined(tax.name),
    taxPercentage: toDecimalString(tax.rate),
    netAmount: toDecimalString(tax.amount_net_rounded) ?? toDecimalString(tax.amount_net),
    taxAmount: toDecimalString(tax.amount_rounded) ?? toDecimalString(tax.amount),
  }));
}

async function resolveReceiverCompanyId(
  context: Context,
  client: BillomatClient,
  invoice: BillomatInvoice
): Promise<string | undefined> {
  const clientId = trimToUndefined(invoice.client_id);
  if (!clientId) {
    return undefined;
  }

  const mapping = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_COMPANY,
    externalId: clientId,
  });
  if (mapping?.localId) {
    return mapping.localId;
  }

  const record = await client.getClient(clientId);
  const personName = [trimToUndefined(record.first_name), trimToUndefined(record.last_name)]
    .filter((part): part is string => !!part)
    .join(' ');
  const name = trimToUndefined(record.name) ?? trimToUndefined(personName) ?? `Billomat client ${clientId}`;
  const email = trimToUndefined(record.email);

  let companyId: string | undefined;
  try {
    const companies = await context.data.listCompanies({ query: email ?? name, limit: 10 });
    companyId = companies.items.find((company) => {
      if (email && company.email && company.email.toLowerCase() === email.toLowerCase()) {
        return true;
      }
      return company.name === name;
    })?.id;
  } catch (searchError) {
    context.logger.warn('Company lookup failed; creating a new company.', {
      error: toErrorMessage(searchError),
    });
  }

  if (!companyId) {
    const created = await context.data.createCompany({
      name,
      email,
      phone: trimToUndefined(record.phone),
      url: trimToUndefined(record.www),
      street: trimToUndefined(record.street),
      zip: trimToUndefined(record.zip),
      city: trimToUndefined(record.city),
      state: trimToUndefined(record.state),
      countryIso: trimToUndefined(record.country_code)?.toUpperCase(),
      vatId: trimToUndefined(record.vat_number),
      taxNumber: trimToUndefined(record.tax_number),
    });
    companyId = created.companyId;
  }

  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_COMPANY,
    localId: companyId,
    externalId: clientId,
    metadata: { name, email: email ?? null },
  });

  return companyId;
}

async function recordPaymentForImportedInvoice(context: Context, payment: BillomatPayment): Promise<boolean> {
  const invoiceId = trimToUndefined(payment.invoice_id);
  if (!invoiceId) {
    return false;
  }
  const mapping = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    externalId: invoiceId,
  });
  if (!mapping?.localId) {
    // Not imported (yet): an invoice's payments are recorded when it is imported.
    return false;
  }
  const mappedCurrency = typeof mapping.metadata?.currency === 'string' ? mapping.metadata.currency : undefined;
  const currency = trimToUndefined(payment.currency_code) ?? mappedCurrency ?? 'EUR';
  return recordPayment(context, payment, mapping.localId, currency);
}

/** Record one Billomat payment allocated to the document. Returns whether a new payment was recorded. */
async function recordPayment(
  context: Context,
  payment: BillomatPayment,
  documentId: string,
  currency: string
): Promise<boolean> {
  const amount = toDecimalString(payment.amount);
  const paymentDate = toDateOnly(payment.date);
  if (
    !amount ||
    !((firstFinite(amount) ?? 0) > 0) ||
    !paymentDate ||
    NON_CASH_PAYMENT_TYPES.has((payment.type ?? '').toUpperCase())
  ) {
    return false;
  }

  const existing = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_PAYMENT,
    externalId: payment.id,
  });
  if (existing?.localId) {
    return false;
  }

  const created = await context.payments.create({
    paymentDate,
    amount,
    currency: currency.toUpperCase(),
    direction: 'INCOMING',
    reference: `Billomat payment ${payment.id}`,
    notes: trimToUndefined(payment.comment),
    externalRef: `billomat:payment:${payment.id}`,
    allocations: [{ documentId, amount }],
  });

  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_PAYMENT,
    localId: created.paymentId,
    externalId: payment.id,
    metadata: {
      billomatInvoiceId: trimToUndefined(payment.invoice_id) ?? null,
      allocatedDocumentId: documentId,
      amount,
      currency: currency.toUpperCase(),
      type: trimToUndefined(payment.type) ?? null,
      duplicate: created.duplicate,
      allocationError: created.allocationError ?? null,
    },
  });

  return !created.duplicate;
}

function toIsoDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}
