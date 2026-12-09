import type {
  IntegrationContext,
  IntegrationHandler,
  MappingRecord,
  ScheduleInput,
  StructuredLineItemInput,
  StructuredTaxItemInput,
} from '@invoiceleaf/integration-sdk';
import {
  firstFinite,
  toBoundedInt,
  toDateOnly,
  toErrorMessage,
  toFiniteNumber,
  trimToUndefined,
} from '@invoiceleaf/integration-sdk';
import type {
  EasybillIntegrationConfig,
  EasybillInvoiceSyncState,
  InvoiceImportResult,
  StopReason,
} from '../types.js';
import type {
  EasybillCustomer,
  EasybillDocument,
  EasybillDocumentAddress,
  EasybillDocumentPayment,
  EasybillDocumentPosition,
} from '../easybill/client.js';
import { EasybillClient, centsToDecimalString, isRateLimited } from '../easybill/client.js';

type Context = IntegrationContext<EasybillIntegrationConfig>;
type RunCounters = Omit<InvoiceImportResult, 'success' | 'message' | 'error' | 'stoppedEarly'>;

const SYSTEM = 'easybill';
const ENTITY_INVOICE = 'invoice';
const ENTITY_COMPANY = 'company';
const ENTITY_PAYMENT = 'payment';
const SYNC_STATE_KEY = 'easybill:invoiceSync';
const DEFAULT_LOOKBACK_DAYS = 90;
const MAX_LOOKBACK_DAYS = 730;
const PAGE_SIZE = 100;
/**
 * No new work starts after this much time, so the run can store its progress
 * well inside the runtime's default 30 second execution limit.
 */
const RUN_TIME_BUDGET_MS = 20_000;
const MAX_REPORTED_FAILURES = 25;

interface InvoiceEntry {
  document: EasybillDocument;
  mapping: MappingRecord | null;
}

export const pullInvoicesFromEasybill: IntegrationHandler<
  ScheduleInput,
  InvoiceImportResult,
  EasybillIntegrationConfig
> = async (_input, context: Context): Promise<InvoiceImportResult> => {
  const startedAt = new Date().toISOString();
  const deadline = Date.now() + RUN_TIME_BUDGET_MS;
  const counters: RunCounters = {
    startedAt,
    completedAt: startedAt,
    processed: 0,
    imported: 0,
    skipped: 0,
    paymentsRecorded: 0,
    failed: 0,
    failures: [],
    checkpointUpdated: false,
  };

  try {
    const apiKey = await context.credentials.getApiKey(SYSTEM);
    const client = new EasybillClient(apiKey);
    const today = startedAt.slice(0, 10);
    const lookbackDays = toBoundedInt(
      context.config.initialSyncLookbackDays,
      DEFAULT_LOOKBACK_DAYS,
      1,
      MAX_LOOKBACK_DAYS
    );

    const state = await readSyncState(context);
    const editedFrom = state?.editedFrom ?? addDays(today, -lookbackDays);
    // edited_at is filtered by day in Europe/Berlin time, which can be ahead
    // of UTC, so a new window reaches one day past the UTC date.
    const window = state?.resume ?? {
      editedTo: addDays(today, 1),
      page: 1,
      openedOn: today,
      hadFailures: false,
    };

    let page = window.page;
    let hadFailures = window.hadFailures;
    let stoppedEarly: StopReason | undefined;
    let complete = false;

    while (!complete && !stoppedEarly) {
      if (Date.now() >= deadline) {
        stoppedEarly = 'time_budget';
        break;
      }
      let list;
      try {
        list = await client.listInvoices({ editedFrom, editedTo: window.editedTo, page, limit: PAGE_SIZE });
      } catch (error) {
        if (isRateLimited(error)) {
          stoppedEarly = 'rate_limited';
          break;
        }
        throw error;
      }

      const items = list.items ?? [];
      const outcome = await processPage(context, client, items, counters, deadline);
      hadFailures = hadFailures || outcome.failed;
      stoppedEarly = outcome.stoppedEarly;
      if (!stoppedEarly) {
        if (page >= list.pages || items.length === 0) {
          complete = true;
        } else {
          page += 1;
        }
      }
    }

    // A completed window moves the checkpoint to the day before it was
    // opened. Failed invoices keep the checkpoint where it is so the window
    // is scanned again; imported invoices are skipped through their mapping.
    let nextState: EasybillInvoiceSyncState;
    if (complete) {
      const nextFrom = addDays(window.openedOn, -1);
      nextState = { editedFrom: !hadFailures && nextFrom > editedFrom ? nextFrom : editedFrom };
    } else {
      nextState = {
        editedFrom,
        resume: { editedTo: window.editedTo, page, openedOn: window.openedOn, hadFailures },
      };
    }
    if (JSON.stringify(nextState) !== JSON.stringify(state)) {
      counters.checkpointUpdated = await writeSyncState(context, nextState);
    }

    return {
      ...counters,
      completedAt: new Date().toISOString(),
      success: counters.failed === 0,
      stoppedEarly,
      message: buildMessage(counters, stoppedEarly),
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('easybill invoice import run failed', { error: message });
    return {
      ...counters,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

/**
 * Process one page of invoices: look up their mappings, load the payments of
 * every invoice whose paid amount changed with one request, then import and
 * record payments invoice by invoice.
 */
async function processPage(
  context: Context,
  client: EasybillClient,
  documents: EasybillDocument[],
  counters: RunCounters,
  deadline: number
): Promise<{ failed: boolean; stoppedEarly?: StopReason }> {
  let failed = false;
  const fail = (document: EasybillDocument, error: unknown): void => {
    failed = true;
    counters.failed += 1;
    if (counters.failures.length < MAX_REPORTED_FAILURES) {
      counters.failures.push({ externalId: String(document.id), reason: toErrorMessage(error) });
    }
    context.logger.error('easybill invoice import failed', {
      easybillDocumentId: document.id,
      error: toErrorMessage(error),
    });
  };

  const entries: InvoiceEntry[] = [];
  for (const document of documents) {
    // The list query already asks for finalized invoices only.
    if (document.type !== 'INVOICE' || document.is_draft === true) {
      counters.skipped += 1;
      continue;
    }
    try {
      const mapping = await context.mappings.findByExternal({
        system: SYSTEM,
        entity: ENTITY_INVOICE,
        externalId: String(document.id),
      });
      entries.push({ document, mapping });
    } catch (error) {
      counters.processed += 1;
      fail(document, error);
    }
  }

  const paymentDocumentIds = entries.filter(needsPaymentSync).map((entry) => entry.document.id);
  const paymentsByDocument = new Map<number, EasybillDocumentPayment[]>();
  let paymentsError: string | undefined;
  if (paymentDocumentIds.length > 0) {
    try {
      for (const payment of await client.listPayments(paymentDocumentIds)) {
        const list = paymentsByDocument.get(payment.document_id) ?? [];
        list.push(payment);
        paymentsByDocument.set(payment.document_id, list);
      }
    } catch (error) {
      if (isRateLimited(error)) {
        return { failed, stoppedEarly: 'rate_limited' };
      }
      paymentsError = toErrorMessage(error);
    }
  }

  for (const entry of entries) {
    if (Date.now() >= deadline) {
      return { failed, stoppedEarly: 'time_budget' };
    }
    try {
      if (paymentsError && needsPaymentSync(entry)) {
        throw new Error(`Could not load easybill payments: ${paymentsError}`);
      }
      const outcome = await syncInvoice(
        context,
        client,
        entry,
        paymentsByDocument.get(entry.document.id) ?? []
      );
      counters.processed += 1;
      counters.paymentsRecorded += outcome.paymentsRecorded;
      if (outcome.imported) {
        counters.imported += 1;
      } else if (outcome.paymentsRecorded === 0) {
        counters.skipped += 1;
      }
    } catch (error) {
      if (isRateLimited(error)) {
        return { failed, stoppedEarly: 'rate_limited' };
      }
      counters.processed += 1;
      fail(entry.document, error);
    }
  }

  return { failed };
}

async function syncInvoice(
  context: Context,
  client: EasybillClient,
  entry: InvoiceEntry,
  payments: EasybillDocumentPayment[]
): Promise<{ imported: boolean; paymentsRecorded: number }> {
  const { document } = entry;
  let documentId = entry.mapping?.localId;
  let metadata: Record<string, unknown> = entry.mapping?.metadata ?? {};
  let imported = false;

  if (!documentId) {
    const skipReason = importSkipReason(document);
    if (skipReason) {
      context.logger.debug('Skipping easybill invoice', { easybillDocumentId: document.id, reason: skipReason });
      return { imported: false, paymentsRecorded: 0 };
    }
    ({ documentId, metadata } = await importInvoice(context, client, document));
    imported = true;
  }

  let paymentsRecorded = 0;
  if (needsPaymentSync(entry)) {
    const companyId = typeof metadata.companyId === 'string' ? metadata.companyId : undefined;
    paymentsRecorded = await recordPayments(context, document, documentId, companyId, payments);
    // Remember the paid amount the recorded payments add up to, so the
    // payments of this invoice are only loaded again when it changes.
    await context.mappings.upsert({
      system: SYSTEM,
      entity: ENTITY_INVOICE,
      localId: documentId,
      externalId: String(document.id),
      metadata: { ...metadata, paidAmountCents: toFiniteNumber(document.paid_amount, 0) },
    });
  }

  return { imported, paymentsRecorded };
}

function needsPaymentSync(entry: InvoiceEntry): boolean {
  const paidCents = toFiniteNumber(entry.document.paid_amount, 0);
  if (paidCents <= 0) {
    return false;
  }
  if (!entry.mapping && importSkipReason(entry.document)) {
    return false;
  }
  const recordedCents = toFiniteNumber(entry.mapping?.metadata?.paidAmountCents as number | string | undefined, 0);
  return paidCents !== recordedCents;
}

/** Why an invoice that is not imported yet is left out, or undefined to import it. */
function importSkipReason(document: EasybillDocument): string | undefined {
  if (document.cancel_id != null) {
    return 'cancelled';
  }
  if (toFiniteNumber(document.amount, 0) === 0 && billablePositions(document).length === 0) {
    return 'empty';
  }
  return undefined;
}

async function importInvoice(
  context: Context,
  client: EasybillClient,
  document: EasybillDocument
): Promise<{ documentId: string; metadata: Record<string, unknown> }> {
  const externalId = String(document.id);
  const currency = (trimToUndefined(document.currency ?? undefined) ?? 'EUR').toUpperCase();
  const invoiceNumber = trimToUndefined(document.number ?? undefined);
  const receiverId = await resolveReceiverCompanyId(context, document);
  const positions = billablePositions(document);
  const lineItems = positions.map(toLineItem);

  // A failed PDF download imports the invoice without its file. A rate limit
  // is the exception: the invoice is left for the next run so that it does
  // not lose its PDF for good.
  let contentBase64: string | undefined;
  try {
    contentBase64 = await client.downloadDocumentPdf(document.id);
  } catch (pdfError) {
    if (isRateLimited(pdfError)) {
      throw pdfError;
    }
    context.logger.warn('easybill invoice PDF download failed; importing without the file.', {
      easybillDocumentId: document.id,
      error: toErrorMessage(pdfError),
    });
  }

  const totalCents = toFiniteNumber(document.amount, 0);
  const netCents = toFiniteNumber(document.amount_net, totalCents);
  const total = centsToDecimalString(totalCents);

  const importResult = await context.data.createStructuredDocument({
    source: SYSTEM,
    externalRef: `easybill:invoice:${externalId}`,
    description:
      trimToUndefined(document.title ?? undefined) ?? `Imported from easybill invoice ${invoiceNumber ?? externalId}`,
    invoiceId: invoiceNumber,
    invoiceDate: toDateOnly(document.document_date ?? undefined),
    dueDate: toDateOnly(document.due_date ?? undefined),
    currency,
    accountingType: 'RECEIVABLE',
    receiverId,
    netAmount: centsToDecimalString(netCents),
    taxAmount: centsToDecimalString(totalCents - netCents),
    totalAmount: total,
    // The amount printed as due; payments are recorded as allocations.
    amountDue: total,
    lineItems: lineItems.length > 0 ? lineItems : undefined,
    taxItems: buildTaxItems(document, positions),
    fileName: contentBase64 ? `${toFileName(invoiceNumber ?? `easybill-${externalId}`)}.pdf` : undefined,
    contentType: contentBase64 ? 'application/pdf' : undefined,
    contentBase64,
  });

  const metadata: Record<string, unknown> = {
    direction: 'inbound',
    invoiceNumber: invoiceNumber ?? null,
    customerId: document.customer_id != null ? String(document.customer_id) : null,
    companyId: receiverId ?? null,
    paidAmountCents: 0,
    duplicate: importResult.duplicate,
  };
  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    localId: importResult.documentId,
    externalId,
    metadata,
  });

  await context.data.patchDocumentIntegrationMeta({
    documentId: importResult.documentId,
    system: SYSTEM,
    externalId,
    status: 'synced',
    lastSyncedAt: new Date().toISOString(),
    metadata: {
      easybillDocumentId: externalId,
      invoiceNumber: invoiceNumber ?? null,
      direction: 'inbound',
      duplicate: importResult.duplicate,
    },
  });

  return { documentId: importResult.documentId, metadata };
}

/** Items that count towards the totals; text lines and uncharged items are left out. */
function billablePositions(document: EasybillDocument): EasybillDocumentPosition[] {
  return (document.items ?? []).filter((item) => (item.type ?? 'POSITION') === 'POSITION');
}

function toLineItem(position: EasybillDocumentPosition, index: number): StructuredLineItemInput {
  const netCents = firstFinite(position.total_price_net);
  const grossCents = firstFinite(position.total_price_gross);
  const unitCents = firstFinite(position.single_price_net);
  return {
    name:
      trimToUndefined(position.description ?? undefined)
      ?? trimToUndefined(position.number ?? undefined)
      ?? `easybill item ${index + 1}`,
    quantity: firstFinite(position.quantity),
    unitAmount: unitCents !== undefined ? centsToDecimalString(unitCents) : undefined,
    taxPercentage: firstFinite(position.vat_percent),
    netAmount: netCents !== undefined ? centsToDecimalString(netCents) : undefined,
    taxAmount:
      netCents !== undefined && grossCents !== undefined ? centsToDecimalString(grossCents - netCents) : undefined,
    totalAmount: grossCents !== undefined ? centsToDecimalString(grossCents) : undefined,
  };
}

/**
 * One tax item per VAT rate. A single rate takes the document totals. Several
 * rates are summed from the items, but only when those sums match the
 * document totals (a discount on the whole document lowers the totals
 * without changing the items, and is not spread over the rates here).
 */
function buildTaxItems(
  document: EasybillDocument,
  positions: EasybillDocumentPosition[]
): StructuredTaxItemInput[] | undefined {
  const rates = new Map<number, { net: number; tax: number }>();
  for (const position of positions) {
    const net = firstFinite(position.total_price_net);
    const gross = firstFinite(position.total_price_gross);
    if (net === undefined || gross === undefined) {
      return undefined;
    }
    const rate = firstFinite(position.vat_percent) ?? 0;
    const sums = rates.get(rate) ?? { net: 0, tax: 0 };
    sums.net += net;
    sums.tax += gross - net;
    rates.set(rate, sums);
  }
  if (rates.size === 0) {
    return undefined;
  }

  const totalCents = toFiniteNumber(document.amount, 0);
  const netCents = toFiniteNumber(document.amount_net, totalCents);
  const taxCents = totalCents - netCents;
  if (rates.size === 1) {
    const [rate] = rates.keys();
    return [
      {
        name: `${rate}% VAT`,
        taxPercentage: rate,
        netAmount: centsToDecimalString(netCents),
        taxAmount: centsToDecimalString(taxCents),
      },
    ];
  }

  const groups = [...rates.entries()].sort(([a], [b]) => a - b);
  const sumNet = groups.reduce((sum, [, sums]) => sum + Math.round(sums.net), 0);
  const sumTax = groups.reduce((sum, [, sums]) => sum + Math.round(sums.tax), 0);
  // Allow one cent of rounding per rate.
  if (Math.abs(sumNet - netCents) > groups.length || Math.abs(sumTax - taxCents) > groups.length) {
    return undefined;
  }
  return groups.map(([rate, sums]) => ({
    name: `${rate}% VAT`,
    taxPercentage: rate,
    netAmount: centsToDecimalString(Math.round(sums.net)),
    taxAmount: centsToDecimalString(Math.round(sums.tax)),
  }));
}

async function resolveReceiverCompanyId(context: Context, document: EasybillDocument): Promise<string | undefined> {
  const customerId = document.customer_id != null ? String(document.customer_id) : undefined;
  const customer = document.customer_snapshot ?? undefined;
  const name = partyName(customer) ?? partyName(document.address ?? undefined);
  const email = trimToUndefined(customer?.emails?.[0] ?? undefined);
  if (!customerId && !name && !email) {
    return undefined;
  }

  if (customerId) {
    const mapping = await context.mappings.findByExternal({
      system: SYSTEM,
      entity: ENTITY_COMPANY,
      externalId: customerId,
    });
    if (mapping?.localId) {
      return mapping.localId;
    }
  }

  let companyId: string | undefined;
  const query = email ?? name;
  if (query) {
    try {
      const companies = await context.data.listCompanies({ query, limit: 10 });
      const match = companies.items.find((company) => {
        if (email && company.email && company.email.toLowerCase() === email.toLowerCase()) {
          return true;
        }
        return !!name && company.name === name;
      });
      companyId = match?.id;
    } catch (searchError) {
      context.logger.warn('Company lookup failed; creating a new company.', {
        error: toErrorMessage(searchError),
      });
    }
  }

  if (!companyId) {
    const address = customer ?? document.address ?? undefined;
    const country = trimToUndefined(address?.country ?? undefined)?.toUpperCase();
    const created = await context.data.createCompany({
      name: name ?? email ?? `easybill customer ${customerId}`,
      email,
      phone: trimToUndefined(customer?.phone_1 ?? undefined),
      url: trimToUndefined(customer?.internet ?? undefined),
      street: trimToUndefined(address?.street ?? undefined),
      zip: trimToUndefined(address?.zip_code ?? undefined),
      city: trimToUndefined(address?.city ?? undefined),
      countryIso: country && /^[A-Z]{2}$/.test(country) ? country : undefined,
      vatId: trimToUndefined(customer?.vat_identifier ?? undefined),
      taxNumber: trimToUndefined(customer?.tax_number ?? undefined),
    });
    companyId = created.companyId;
  }

  if (customerId && companyId) {
    await context.mappings.upsert({
      system: SYSTEM,
      entity: ENTITY_COMPANY,
      localId: companyId,
      externalId: customerId,
      metadata: {
        customerNumber: trimToUndefined(customer?.number ?? undefined) ?? null,
        customerName: name ?? null,
        customerEmail: email ?? null,
      },
    });
  }

  return companyId;
}

function partyName(party: EasybillCustomer | EasybillDocumentAddress | undefined): string | undefined {
  if (!party) {
    return undefined;
  }
  const person = [party.first_name, party.last_name]
    .map((part) => trimToUndefined(part ?? undefined))
    .filter((part): part is string => !!part)
    .join(' ');
  return (
    trimToUndefined(party.company_name ?? undefined)
    ?? trimToUndefined(person)
    ?? trimToUndefined(('display_name' in party ? party.display_name : undefined) ?? undefined)
  );
}

/** Record the easybill payments of an invoice that are not recorded yet, each allocated to the document. */
async function recordPayments(
  context: Context,
  document: EasybillDocument,
  documentId: string,
  companyId: string | undefined,
  payments: EasybillDocumentPayment[]
): Promise<number> {
  const currency = (trimToUndefined(document.currency ?? undefined) ?? 'EUR').toUpperCase();
  let recorded = 0;

  for (const payment of [...payments].sort((a, b) => a.id - b.id)) {
    const externalId = String(payment.id);
    const existing = await context.mappings.findByExternal({
      system: SYSTEM,
      entity: ENTITY_PAYMENT,
      externalId,
    });
    if (existing?.localId) {
      continue;
    }

    const cents = toFiniteNumber(payment.amount, 0);
    if (cents <= 0) {
      context.logger.warn('Skipping easybill payment without a positive amount.', {
        easybillPaymentId: payment.id,
        easybillDocumentId: document.id,
      });
      continue;
    }

    const amount = centsToDecimalString(cents);
    const notes = [payment.type, payment.provider, payment.notice]
      .map((part) => trimToUndefined(part ?? undefined))
      .filter((part): part is string => !!part)
      .join(' | ');
    const created = await context.payments.create({
      paymentDate:
        toDateOnly(payment.payment_at ?? undefined)
        ?? toDateOnly(document.paid_at ?? undefined)
        ?? new Date().toISOString().slice(0, 10),
      amount,
      currency,
      direction: 'INCOMING',
      companyId,
      reference: trimToUndefined(payment.reference ?? undefined) ?? `easybill payment ${externalId}`,
      notes: notes || undefined,
      externalRef: `easybill:payment:${externalId}`,
      allocations: [{ documentId, amount }],
    });

    await context.mappings.upsert({
      system: SYSTEM,
      entity: ENTITY_PAYMENT,
      localId: created.paymentId,
      externalId,
      metadata: {
        easybillDocumentId: String(document.id),
        allocatedDocumentId: documentId,
        amount,
        currency,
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

async function readSyncState(context: Context): Promise<EasybillInvoiceSyncState | null> {
  try {
    const state = await context.state.get<EasybillInvoiceSyncState>(SYNC_STATE_KEY);
    return state && isIsoDay(state.editedFrom) ? state : null;
  } catch (stateError) {
    context.logger.warn('Could not read the easybill sync checkpoint; using the initial lookback window.', {
      key: SYNC_STATE_KEY,
      error: toErrorMessage(stateError),
    });
    return null;
  }
}

async function writeSyncState(context: Context, state: EasybillInvoiceSyncState): Promise<boolean> {
  try {
    await context.state.set<EasybillInvoiceSyncState>(SYNC_STATE_KEY, state);
    return true;
  } catch (stateError) {
    context.logger.warn('Could not store the easybill sync checkpoint.', {
      key: SYNC_STATE_KEY,
      error: toErrorMessage(stateError),
    });
    return false;
  }
}

function buildMessage(counters: RunCounters, stoppedEarly: StopReason | undefined): string {
  const summary = `Imported ${counters.imported} easybill invoice(s) and recorded ${counters.paymentsRecorded} payment(s)`;
  const failures = counters.failed > 0 ? ` with ${counters.failed} failure(s)` : '';
  if (stoppedEarly === 'rate_limited') {
    return `${summary}${failures}. easybill's request limit was reached; the next run continues where this one stopped.`;
  }
  if (stoppedEarly === 'time_budget') {
    return `${summary}${failures}. The run reached its time limit; the next run continues where this one stopped.`;
  }
  return `${summary}${failures}.`;
}

function addDays(isoDay: string, days: number): string {
  const date = new Date(`${isoDay}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function isIsoDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function toFileName(value: string): string {
  return value.replace(/[\\/:*?"<>|\s]+/g, '-');
}
