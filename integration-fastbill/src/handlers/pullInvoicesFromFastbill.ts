import type {
  IntegrationContext,
  IntegrationHandler,
  ScheduleInput,
  StructuredLineItemInput,
  StructuredTaxItemInput,
} from '@invoiceleaf/integration-sdk';
import { firstFinite, toBoundedInt, toErrorMessage } from '@invoiceleaf/integration-sdk';
import type { FastBillIntegrationConfig, FastBillSyncState, InvoiceImportResult, SyncFailure } from '../types.js';
import type {
  FastBillClient,
  FastBillInvoice,
  FastBillInvoiceItem,
  FastBillPayment,
  FastBillVatItem,
} from '../fastbill/client.js';
import { createFastBillClient, SYSTEM } from '../fastbill/connection.js';
import { addDecimals, asArray, subtractDecimals, toDecimalString, toFastBillDate, toText } from '../fastbill/values.js';

const ENTITY_INVOICE = 'invoice';
const ENTITY_COMPANY = 'company';
const ENTITY_PAYMENT = 'payment';
const SYNC_STATE_KEY = 'fastbill:invoiceSync';
const DEFAULT_LOOKBACK_DAYS = 90;
/** FastBill filters LASTUPDATE by day: read from the day before the last complete run. */
const CHANGED_MARGIN_DAYS = 1;
/**
 * Invoices dated, or paid, within this many days before the last complete
 * run are read again, in case finalizing an invoice or entering a payment
 * does not change its LASTUPDATE.
 */
const RESCAN_DAYS = 7;
const MAX_IMPORTS_PER_RUN = 25;
const IMPORTED_STATES = ['unpaid', 'overdue', 'paid'];
const MAX_REPORTED_FAILURES = 25;
/** Length of the line item name column in InvoiceLeaf. */
const MAX_ITEM_NAME_LENGTH = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

type Context = IntegrationContext<FastBillIntegrationConfig>;

interface PaymentRecord {
  /** Mapping key: FastBill's PAYMENT_ID, or a key derived from the invoice when there is none. */
  key: string;
  paymentDate: string;
  amount: string;
  currency: string;
  reference: string;
  notes?: string;
  /** How it was paid, as FastBill names it. */
  type?: string;
}

export const pullInvoicesFromFastbill: IntegrationHandler<
  ScheduleInput,
  InvoiceImportResult,
  FastBillIntegrationConfig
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

  try {
    const client = await createFastBillClient(context);
    const lookbackDays = toBoundedInt(context.config.initialSyncLookbackDays, DEFAULT_LOOKBACK_DAYS, 1, 730);

    const lastCompleteRunAt = await readLastCompleteRun(context);
    const firstRunFrom = toIsoDate(Date.now() - lookbackDays * DAY_MS);
    const changedFrom =
      lastCompleteRunAt === undefined ? firstRunFrom : toIsoDate(lastCompleteRunAt - CHANGED_MARGIN_DAYS * DAY_MS);
    const recentFrom =
      lastCompleteRunAt === undefined ? firstRunFrom : toIsoDate(lastCompleteRunAt - RESCAN_DAYS * DAY_MS);

    const invoices = await listInvoices(client, [
      { TYPE: 'outgoing', START_LASTUPDATE: changedFrom },
      { TYPE: 'outgoing', START_DATE: recentFrom },
      { TYPE: 'outgoing', START_PAID_DATE: recentFrom },
    ]);

    let complete = true;
    let deferred = 0;
    for (const invoice of invoices) {
      const invoiceId = String(invoice.INVOICE_ID);
      if (!isImportable(invoice)) {
        result.processed += 1;
        result.skipped += 1;
        continue;
      }
      try {
        const existing = await context.mappings.findByExternal({
          system: SYSTEM,
          entity: ENTITY_INVOICE,
          externalId: invoiceId,
        });
        if (existing?.localId) {
          // Already imported: record payments FastBill lists that are new.
          result.processed += 1;
          result.skipped += 1;
          result.paymentsRecorded += await recordPayments(context, invoice, existing.localId);
          continue;
        }
        if (result.imported >= MAX_IMPORTS_PER_RUN) {
          deferred += 1;
          complete = false;
          continue;
        }
        result.processed += 1;
        result.paymentsRecorded += await importInvoice(context, client, invoice);
        result.imported += 1;
      } catch (error) {
        complete = false;
        result.failed += 1;
        if (failures.length < MAX_REPORTED_FAILURES) {
          failures.push({ externalId: invoiceId, reason: toErrorMessage(error) });
        }
        context.logger.error('FastBill invoice import failed', { invoiceId, error: toErrorMessage(error) });
      }
    }
    if (deferred > 0) {
      context.logger.info('FastBill import limit reached; the remaining invoices follow in the next run.', {
        imported: result.imported,
        deferred,
      });
    }

    if (complete) {
      try {
        await context.state.set<FastBillSyncState>(SYNC_STATE_KEY, { lastCompleteRunAt: startedAt });
        result.checkpointUpdated = true;
      } catch (stateError) {
        context.logger.warn('Could not store the FastBill sync checkpoint.', {
          key: SYNC_STATE_KEY,
          error: toErrorMessage(stateError),
        });
      }
    }

    const summary = `Imported ${result.imported} FastBill invoice(s) and recorded ${result.paymentsRecorded} payment(s)`;
    return {
      ...result,
      completedAt: new Date().toISOString(),
      success: result.failed === 0,
      message:
        result.failed > 0
          ? `${summary} with ${result.failed} failure(s).`
          : deferred > 0
            ? `${summary}. ${deferred} more invoice(s) follow in the next run.`
            : `${summary}.`,
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('FastBill import run failed', { error: message });
    return {
      ...result,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

/** Run each filter and merge the results, each invoice once. */
async function listInvoices(
  client: FastBillClient,
  filters: Array<Record<string, string>>
): Promise<FastBillInvoice[]> {
  const byId = new Map<string, FastBillInvoice>();
  for (const filter of filters) {
    for (const invoice of await client.listInvoices(filter)) {
      const id = toText(invoice.INVOICE_ID);
      if (id && !byId.has(id)) {
        byId.set(id, invoice);
      }
    }
  }
  return [...byId.values()];
}

/** Finalized outgoing invoices: not drafts, not cancellation invoices, not canceled. */
function isImportable(invoice: FastBillInvoice): boolean {
  return (
    (toText(invoice.TYPE) ?? '').toLowerCase() === 'outgoing' &&
    IMPORTED_STATES.includes((toText(invoice.STATE) ?? '').toLowerCase()) &&
    firstFinite(invoice.IS_CANCELED) !== 1
  );
}

function isPaid(invoice: FastBillInvoice): boolean {
  return (toText(invoice.STATE) ?? '').toLowerCase() === 'paid';
}

function currencyOf(invoice: FastBillInvoice): string {
  return (toText(invoice.CURRENCY_CODE) ?? 'EUR').toUpperCase();
}

async function readLastCompleteRun(context: Context): Promise<number | undefined> {
  try {
    const state = await context.state.get<FastBillSyncState>(SYNC_STATE_KEY);
    const time = state ? Date.parse(state.lastCompleteRunAt) : Number.NaN;
    return Number.isNaN(time) ? undefined : time;
  } catch (stateError) {
    context.logger.warn('Could not read the FastBill sync checkpoint; using the initial lookback window.', {
      key: SYNC_STATE_KEY,
      error: toErrorMessage(stateError),
    });
    return undefined;
  }
}

/** Import one invoice as a structured document. Returns the number of payments recorded. */
async function importInvoice(context: Context, client: FastBillClient, invoice: FastBillInvoice): Promise<number> {
  const invoiceId = String(invoice.INVOICE_ID);
  const invoiceNumber = toText(invoice.INVOICE_NUMBER);
  const receiverId = await resolveReceiverCompanyId(context, invoice);
  const lineItems = buildLineItems(invoice);
  const taxItems = buildTaxItems(invoice);

  // The PDF is attached as the original file when it can be downloaded; a
  // failed download imports the document without a file.
  let contentBase64: string | undefined;
  const documentUrl = toText(invoice.DOCUMENT_URL);
  if (documentUrl) {
    try {
      contentBase64 = await client.downloadDocument(documentUrl);
    } catch (pdfError) {
      context.logger.warn('FastBill invoice PDF download failed; importing without the file.', {
        invoiceId,
        error: toErrorMessage(pdfError),
      });
    }
  }

  const importResult = await context.data.createStructuredDocument({
    source: SYSTEM,
    externalRef: `fastbill:invoice:${invoiceId}`,
    description: toText(invoice.INVOICE_TITLE) ?? `Imported from FastBill invoice ${invoiceNumber ?? invoiceId}`,
    invoiceId: invoiceNumber,
    invoiceDate: toFastBillDate(invoice.INVOICE_DATE),
    dueDate: toFastBillDate(invoice.DUE_DATE),
    currency: currencyOf(invoice),
    accountingType: 'RECEIVABLE',
    receiverId,
    netAmount: toDecimalString(invoice.SUB_TOTAL),
    taxAmount: toDecimalString(invoice.VAT_TOTAL),
    totalAmount: toDecimalString(invoice.TOTAL),
    amountDue: amountDue(invoice),
    lineItems: lineItems.length > 0 ? lineItems : undefined,
    taxItems: taxItems.length > 0 ? taxItems : undefined,
    fileName: contentBase64 ? `${invoiceNumber ?? `fastbill-${invoiceId}`}.pdf` : undefined,
    contentType: contentBase64 ? 'application/pdf' : undefined,
    contentBase64,
  });

  // Payments are recorded before the invoice mapping is stored: when this
  // fails, the next run imports the invoice again (createStructuredDocument
  // dedupes on externalRef) and retries the payments.
  const paymentsRecorded = await recordPayments(context, invoice, importResult.documentId);

  const state = (toText(invoice.STATE) ?? '').toLowerCase();
  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    localId: importResult.documentId,
    externalId: invoiceId,
    metadata: {
      direction: 'inbound',
      invoiceNumber: invoiceNumber ?? null,
      fastbillState: state || null,
      customerId: toText(invoice.CUSTOMER_ID) ?? null,
      currency: currencyOf(invoice),
      duplicate: importResult.duplicate,
    },
  });

  await context.data.patchDocumentIntegrationMeta({
    documentId: importResult.documentId,
    system: SYSTEM,
    externalId: invoiceId,
    status: 'synced',
    lastSyncedAt: new Date().toISOString(),
    metadata: {
      fastbillInvoiceId: invoiceId,
      invoiceNumber: invoiceNumber ?? null,
      fastbillState: state || null,
      direction: 'inbound',
      duplicate: importResult.duplicate,
    },
  });

  return paymentsRecorded;
}

/** Zero for paid invoices, otherwise the total less the listed payments (not below zero). */
function amountDue(invoice: FastBillInvoice): string | undefined {
  const total = toDecimalString(invoice.TOTAL);
  if (!total) {
    return undefined;
  }
  if (isPaid(invoice)) {
    return '0';
  }
  const paid = asArray<FastBillPayment>(invoice.PAYMENTS).reduce(
    (sum, payment) => addDecimals(sum, toDecimalString(payment.AMOUNT) ?? '0'),
    '0'
  );
  const open = subtractDecimals(total, paid);
  return (firstFinite(open) ?? 0) < 0 ? '0' : open;
}

function buildLineItems(invoice: FastBillInvoice): StructuredLineItemInput[] {
  // On invoices with gross prices the unit price includes tax, so it is left out.
  const grossPrices = firstFinite(invoice.IS_GROSS) === 1;
  return asArray<FastBillInvoiceItem>(invoice.ITEMS)
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (firstFinite(a.item.SORT_ORDER) ?? a.index) - (firstFinite(b.item.SORT_ORDER) ?? b.index))
    .map(({ item, index }) => {
      const netAmount = toDecimalString(item.COMPLETE_NET);
      const totalAmount = toDecimalString(item.COMPLETE_GROSS);
      return {
        name: (toText(item.DESCRIPTION) ?? `FastBill item ${toText(item.INVOICE_ITEM_ID) ?? index + 1}`).slice(
          0,
          MAX_ITEM_NAME_LENGTH
        ),
        quantity: toDecimalString(item.QUANTITY),
        unitAmount: grossPrices ? undefined : toDecimalString(item.UNIT_PRICE),
        taxPercentage: toDecimalString(item.VAT_PERCENT),
        netAmount,
        taxAmount: netAmount && totalAmount ? subtractDecimals(totalAmount, netAmount) : undefined,
        totalAmount,
      };
    });
}

function buildTaxItems(invoice: FastBillInvoice): StructuredTaxItemInput[] {
  return asArray<FastBillVatItem>(invoice.VAT_ITEMS).map((vat) => ({
    taxPercentage: toDecimalString(vat.VAT_PERCENT),
    netAmount: toDecimalString(vat.COMPLETE_NET),
    taxAmount: toDecimalString(vat.VAT_VALUE),
  }));
}

async function resolveReceiverCompanyId(context: Context, invoice: FastBillInvoice): Promise<string | undefined> {
  const customerId = toText(invoice.CUSTOMER_ID);
  if (!customerId || customerId === '0') {
    return undefined;
  }

  const mapping = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_COMPANY,
    externalId: customerId,
  });
  if (mapping?.localId) {
    return mapping.localId;
  }

  // invoice.get carries the customer's name and address as written on the invoice.
  const personName = [toText(invoice.FIRST_NAME), toText(invoice.LAST_NAME)]
    .filter((part): part is string => !!part)
    .join(' ');
  const name = toText(invoice.ORGANIZATION) ?? toText(personName) ?? `FastBill customer ${customerId}`;

  let companyId: string | undefined;
  try {
    const companies = await context.data.listCompanies({ query: name, limit: 10 });
    companyId = companies.items.find((company) => company.name === name)?.id;
  } catch (searchError) {
    context.logger.warn('Company lookup failed; creating a new company.', {
      error: toErrorMessage(searchError),
    });
  }

  if (!companyId) {
    const created = await context.data.createCompany({
      name,
      street: toText(invoice.ADDRESS),
      addressLine2: toText(invoice.ADDRESS_2),
      zip: toText(invoice.ZIPCODE),
      city: toText(invoice.CITY),
      countryIso: toText(invoice.COUNTRY_CODE)?.toUpperCase(),
      vatId: toText(invoice.VAT_ID),
    });
    companyId = created.companyId;
  }

  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_COMPANY,
    localId: companyId,
    externalId: customerId,
    metadata: { name },
  });

  return companyId;
}

/**
 * The payments to record for an invoice: each entry of PAYMENTS, or, for an
 * invoice marked paid without any listed payment, one payment of the total
 * on PAID_DATE.
 */
function paymentsOf(invoice: FastBillInvoice): PaymentRecord[] {
  const invoiceId = String(invoice.INVOICE_ID);
  const currency = currencyOf(invoice);
  const listed = asArray<FastBillPayment>(invoice.PAYMENTS);
  const records: PaymentRecord[] = [];
  const occurrences = new Map<string, number>();

  for (const payment of listed) {
    const paymentDate = toFastBillDate(payment.DATE);
    const amount = toDecimalString(payment.AMOUNT);
    if (!paymentDate || !amount || !((firstFinite(amount) ?? 0) > 0)) {
      continue;
    }
    let key = toText(payment.PAYMENT_ID);
    if (!key) {
      const base = `${invoiceId}-${paymentDate}-${(firstFinite(amount) ?? 0).toFixed(2)}`;
      const occurrence = (occurrences.get(base) ?? 0) + 1;
      occurrences.set(base, occurrence);
      key = `${base}-${occurrence}`;
    }
    records.push({
      key,
      paymentDate,
      amount,
      currency: (toText(payment.CURRENCY_CODE) ?? currency).toUpperCase(),
      reference: `FastBill payment ${key}`,
      notes: toText(payment.NOTE),
      type: toText(payment.TYPE),
    });
  }

  if (listed.length === 0 && isPaid(invoice)) {
    const paymentDate = toFastBillDate(invoice.PAID_DATE);
    const amount = toDecimalString(invoice.TOTAL);
    if (paymentDate && amount && (firstFinite(amount) ?? 0) > 0) {
      records.push({
        key: `invoice-${invoiceId}-paid`,
        paymentDate,
        amount,
        currency,
        reference: `FastBill invoice ${toText(invoice.INVOICE_NUMBER) ?? invoiceId} marked as paid`,
      });
    }
  }

  return records;
}

/** Record the invoice's payments that are not recorded yet. Returns how many were new. */
async function recordPayments(context: Context, invoice: FastBillInvoice, documentId: string): Promise<number> {
  let recorded = 0;
  for (const payment of paymentsOf(invoice)) {
    const existing = await context.mappings.findByExternal({
      system: SYSTEM,
      entity: ENTITY_PAYMENT,
      externalId: payment.key,
    });
    if (existing?.localId) {
      continue;
    }

    const created = await context.payments.create({
      paymentDate: payment.paymentDate,
      amount: payment.amount,
      currency: payment.currency,
      direction: 'INCOMING',
      reference: payment.reference,
      notes: payment.notes,
      externalRef: `fastbill:payment:${payment.key}`,
      allocations: [{ documentId, amount: payment.amount }],
    });

    await context.mappings.upsert({
      system: SYSTEM,
      entity: ENTITY_PAYMENT,
      localId: created.paymentId,
      externalId: payment.key,
      metadata: {
        fastbillInvoiceId: String(invoice.INVOICE_ID),
        allocatedDocumentId: documentId,
        amount: payment.amount,
        currency: payment.currency,
        type: payment.type ?? null,
        duplicate: created.duplicate,
        allocationError: created.allocationError ?? null,
      },
    });

    if (!created.duplicate) {
      recorded += 1;
    }
  }
  return recorded;
}

function toIsoDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}
