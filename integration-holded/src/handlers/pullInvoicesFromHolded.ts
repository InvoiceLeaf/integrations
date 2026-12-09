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
  trimToUndefined,
} from '@invoiceleaf/integration-sdk';
import type {
  HoldedIntegrationConfig,
  HoldedInvoiceSyncState,
  InvoiceImportResult,
  SyncFailure,
} from '../types.js';
import type { HoldedContact, HoldedInvoice, HoldedInvoiceLine, HoldedPage } from '../holded/client.js';
import { HoldedApiError, HoldedClient } from '../holded/client.js';
import { formatMinorUnits, toDecimalString, toMinorUnits } from '../holded/money.js';

const SYSTEM = 'holded';
const ENTITY_INVOICE = 'invoice';
const ENTITY_COMPANY = 'company';
const ENTITY_PAYMENT = 'payment';
const SYNC_STATE_KEY = 'holded:invoiceSync';
const DEFAULT_LOOKBACK_DAYS = 90;
const DEFAULT_SYNC_INTERVAL_HOURS = 6;
/** Scheduled runs start a little early or late; a run this close to the interval counts as due. */
const INTERVAL_TOLERANCE_MS = 10 * 60 * 1000;
/** Invoices dated this many days back are always listed again, to catch drafts approved later. */
const RESCAN_DAYS = 30;
/** Unpaid invoices keep being checked for payments until they are this old. */
const OPEN_TRACKING_DAYS = 365;
const PAGE_SIZE = 100;
/**
 * Holded requests per run. Holded allows 60 requests per minute on its smaller
 * plans, shared by every API key and integration of the account.
 */
const REQUEST_BUDGET = 40;
/** Worst case for one new invoice: contact, invoice with payments, PDF. */
const REQUESTS_PER_IMPORT = 3;
const MAX_REPORTED_FAILURES = 25;
/** Holded amounts are decimal strings in the document currency; InvoiceLeaf keeps two decimals. */
const PRECISION = 2;

const IMPORTABLE_STATUSES = new Set(['pending', 'partial', 'completed']);
const OPEN_STATUSES = new Set(['pending', 'partial']);

type Context = IntegrationContext<HoldedIntegrationConfig>;

type Outcome =
  | { kind: 'imported' | 'skipped'; paymentsRecorded: number; open: boolean }
  | { kind: 'deferred' };

export const pullInvoicesFromHolded: IntegrationHandler<
  ScheduleInput,
  InvoiceImportResult,
  HoldedIntegrationConfig
> = async (_input, context: Context): Promise<InvoiceImportResult> => {
  const startedAt = new Date().toISOString();
  const failures: SyncFailure[] = [];

  const resultBase: Omit<InvoiceImportResult, 'success' | 'message' | 'error'> = {
    startedAt,
    completedAt: startedAt,
    notDue: false,
    processed: 0,
    imported: 0,
    skipped: 0,
    failed: 0,
    paymentsRecorded: 0,
    failures,
    deferred: 0,
  };

  try {
    const lookbackDays = toBoundedInt(context.config.initialSyncLookbackDays, DEFAULT_LOOKBACK_DAYS, 1, 3650);
    const intervalHours = toBoundedInt(context.config.syncIntervalHours, DEFAULT_SYNC_INTERVAL_HOURS, 1, 24);
    const attachPdf = context.config.attachInvoicePdf ?? true;

    // Every Holded call counts against the account's monthly quota, so a
    // state read failure ends the run instead of risking an unthrottled one.
    const state = (await context.state.get<HoldedInvoiceSyncState>(SYNC_STATE_KEY)) ?? {};
    const now = Date.now();
    if (
      typeof state.lastRunAt === 'number' &&
      now - state.lastRunAt < intervalHours * 3600 * 1000 - INTERVAL_TOLERANCE_MS
    ) {
      return {
        ...resultBase,
        notDue: true,
        completedAt: new Date().toISOString(),
        success: true,
        message: `Not due yet: the last Holded import ran less than ${intervalHours} hour(s) ago.`,
      };
    }

    const apiKey = await context.credentials.getApiKey(SYSTEM);
    const client = new HoldedClient(apiKey, REQUEST_BUDGET);

    const today = dateOnly(now);
    const fromDate = isDateOnly(state.fromDate) ? state.fromDate : addDays(today, -lookbackDays);
    // Recorded before the first request, so a run that fails or times out
    // still counts towards the interval.
    await context.state.set<HoldedInvoiceSyncState>(SYNC_STATE_KEY, { fromDate, lastRunAt: now });

    // The next run lists from the oldest invoice that still needs attention:
    // one not imported yet, or one imported and still waiting for payment.
    const rescanFrom = addDays(today, -RESCAN_DAYS);
    let nextFromDate = rescanFrom > fromDate ? rescanFrom : fromDate;
    const keepFrom = (date: string | undefined): void => {
      if (date && date < nextFromDate) {
        nextFromDate = date;
      }
    };
    const openFloor = addDays(today, -OPEN_TRACKING_DAYS);

    let cursor: string | undefined;
    let stopped = false;
    let listError: string | undefined;
    let lastListedDate: string | undefined;

    do {
      if (client.requestsLeft < 1) {
        stopped = true;
        keepFrom(lastListedDate ?? fromDate);
        break;
      }
      let page: HoldedPage<HoldedInvoice>;
      try {
        page = await client.listInvoices({ fromDate, limit: PAGE_SIZE, cursor });
      } catch (error) {
        listError = toErrorMessage(error);
        keepFrom(lastListedDate ?? fromDate);
        context.logger.error('Holded invoice list request failed', { error: listError });
        break;
      }

      for (const invoice of page.items ?? []) {
        const invoiceDate = toDateOnly(invoice.date ?? undefined);
        lastListedDate = invoiceDate ?? lastListedDate;
        if (stopped) {
          resultBase.deferred += 1;
          keepFrom(invoiceDate);
          continue;
        }
        try {
          const outcome = await syncInvoice(context, client, invoice, attachPdf);
          if (outcome.kind === 'deferred') {
            // Invoices come oldest first, so everything after this one is
            // left for the next run as well.
            stopped = true;
            resultBase.deferred += 1;
            keepFrom(invoiceDate);
            continue;
          }
          resultBase.processed += 1;
          if (outcome.kind === 'imported') {
            resultBase.imported += 1;
          } else {
            resultBase.skipped += 1;
          }
          resultBase.paymentsRecorded += outcome.paymentsRecorded;
          if (outcome.open && invoiceDate && invoiceDate >= openFloor) {
            keepFrom(invoiceDate);
          }
        } catch (error) {
          resultBase.processed += 1;
          resultBase.failed += 1;
          keepFrom(invoiceDate);
          if (failures.length < MAX_REPORTED_FAILURES) {
            failures.push({ externalId: invoice.id, reason: toErrorMessage(error) });
          }
          context.logger.error('Holded invoice import failed', {
            invoiceId: invoice.id,
            error: toErrorMessage(error),
          });
          if (error instanceof HoldedApiError && error.status === 429) {
            // A Holded rate limit: stop calling the API until the next run.
            stopped = true;
          }
        }
      }

      cursor = page.has_more ? trimToUndefined(page.cursor ?? undefined) : undefined;
      if (cursor && stopped) {
        keepFrom(lastListedDate ?? fromDate);
      }
    } while (cursor && !stopped);

    await context.state.set<HoldedInvoiceSyncState>(SYNC_STATE_KEY, { fromDate: nextFromDate, lastRunAt: now });
    resultBase.nextFromDate = nextFromDate;

    const completedAt = new Date().toISOString();
    if (listError) {
      return { ...resultBase, completedAt, success: false, error: listError };
    }
    const left = resultBase.deferred > 0 ? ` ${resultBase.deferred} invoice(s) are left for the next run.` : '';
    return {
      ...resultBase,
      completedAt,
      success: resultBase.failed === 0,
      message:
        resultBase.failed === 0
          ? `Imported ${resultBase.imported} Holded invoice(s) and recorded ${resultBase.paymentsRecorded} payment(s).${left}`
          : `Imported Holded invoices with ${resultBase.failed} failure(s).${left}`,
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('Holded invoice import run failed', { error: message });
    return {
      ...resultBase,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

/**
 * Imports the invoice unless it is already mapped. For an imported invoice
 * whose paid amount changed since it was last read, records the new payments.
 */
async function syncInvoice(
  context: Context,
  client: HoldedClient,
  invoice: HoldedInvoice,
  attachPdf: boolean
): Promise<Outcome> {
  const status = String(invoice.status ?? '');
  const mapping = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    externalId: invoice.id,
  });

  if (!mapping?.localId) {
    if (!IMPORTABLE_STATUSES.has(status)) {
      return { kind: 'skipped', paymentsRecorded: 0, open: false };
    }
    if (client.requestsLeft < REQUESTS_PER_IMPORT) {
      return { kind: 'deferred' };
    }
    const { paymentsRecorded } = await importInvoice(context, client, invoice, attachPdf);
    return { kind: 'imported', paymentsRecorded, open: isOpen(invoice) };
  }

  if (!IMPORTABLE_STATUSES.has(status) || !paymentsTrackable(invoice)) {
    return { kind: 'skipped', paymentsRecorded: 0, open: false };
  }
  const paidNow = toMinorUnits(invoice.payments_total, PRECISION) ?? 0;
  const paidBefore = toMinorUnits(paymentsTotalOf(mapping), PRECISION) ?? 0;
  if (paidNow === paidBefore) {
    return { kind: 'skipped', paymentsRecorded: 0, open: isOpen(invoice) };
  }
  if (client.requestsLeft < 1) {
    return { kind: 'deferred' };
  }
  const detail = await client.getInvoice(invoice.id);
  const paymentsRecorded = await recordPayments(context, detail, mapping.localId);
  await upsertInvoiceMapping(context, mapping.localId, detail, mapping.metadata?.duplicate === true);
  return { kind: 'skipped', paymentsRecorded, open: isOpen(detail) };
}

/** Pending or partially paid: further payments can still arrive and be recorded. */
function isOpen(invoice: HoldedInvoice): boolean {
  return (
    OPEN_STATUSES.has(String(invoice.status ?? '')) &&
    paymentsTrackable(invoice) &&
    (toMinorUnits(invoice.payments_pending, PRECISION) ?? 0) > 0
  );
}

/**
 * Payments are only recorded for invoices in the account currency: Holded
 * stores payment amounts converted to the account currency, and its invoice
 * payment breakdown does not say which currency an amount is in.
 */
function paymentsTrackable(invoice: HoldedInvoice): boolean {
  return (firstFinite(invoice.currency_change) ?? 1) === 1;
}

function paymentsTotalOf(mapping: MappingRecord): string | number | undefined {
  const value = mapping.metadata?.paymentsTotal;
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}

async function importInvoice(
  context: Context,
  client: HoldedClient,
  invoice: HoldedInvoice,
  attachPdf: boolean
): Promise<{ documentId: string; paymentsRecorded: number }> {
  const currency = trimToUndefined(invoice.currency ?? undefined)?.toUpperCase();
  const invoiceNumber = trimToUndefined(invoice.document_number ?? undefined);
  const receiverId = await resolveReceiverCompanyId(context, client, invoice);

  // The list leaves out the payment breakdown; read it only when there is something paid.
  const hasPayments = (toMinorUnits(invoice.payments_total, PRECISION) ?? 0) !== 0;
  const detail = hasPayments && paymentsTrackable(invoice) ? await client.getInvoice(invoice.id) : undefined;
  const source = detail ?? invoice;

  // A PDF download failure imports the invoice without the file instead of failing it.
  let contentBase64: string | undefined;
  if (attachPdf) {
    try {
      contentBase64 = await client.downloadInvoicePdf(invoice.id);
    } catch (pdfError) {
      context.logger.warn('Holded invoice PDF download failed; importing without the file.', {
        invoiceId: invoice.id,
        error: toErrorMessage(pdfError),
      });
    }
  }

  const amounts = documentAmounts(source);
  const importResult = await context.data.createStructuredDocument({
    source: SYSTEM,
    externalRef: `holded:invoice:${invoice.id}`,
    description: `Imported from Holded invoice ${invoiceNumber ?? invoice.id}`,
    invoiceId: invoiceNumber,
    invoiceDate: toDateOnly(source.date ?? undefined),
    dueDate: toDateOnly(source.due_date ?? undefined),
    currency,
    accountingType: 'RECEIVABLE',
    receiverId,
    netAmount: amounts.net !== undefined ? formatMinorUnits(amounts.net, PRECISION) : undefined,
    taxAmount: amounts.tax !== undefined ? formatMinorUnits(amounts.tax, PRECISION) : undefined,
    totalAmount: amounts.total !== undefined ? formatMinorUnits(amounts.total, PRECISION) : undefined,
    amountDue: toDecimalString(source.payments_pending, PRECISION),
    lineItems: buildLineItems(source, amounts),
    taxItems: buildTaxItems(source, amounts),
    fileName: contentBase64 ? pdfFileName(invoiceNumber ?? `holded-${invoice.id}`) : undefined,
    contentType: contentBase64 ? 'application/pdf' : undefined,
    contentBase64,
  });
  const documentId = importResult.documentId;

  // Mapped with nothing paid yet, so payments that fail to record now are
  // picked up again by the next run.
  await upsertInvoiceMapping(context, documentId, { ...source, payments_total: '0' }, importResult.duplicate);

  await context.data.patchDocumentIntegrationMeta({
    documentId,
    system: SYSTEM,
    externalId: invoice.id,
    status: 'synced',
    lastSyncedAt: new Date().toISOString(),
    metadata: {
      holdedInvoiceId: invoice.id,
      invoiceNumber: invoiceNumber ?? null,
      status: source.status ?? null,
      direction: 'inbound',
      duplicate: importResult.duplicate,
    },
  });

  let paymentsRecorded = 0;
  if (hasPayments) {
    if (detail) {
      paymentsRecorded = await recordPayments(context, detail, documentId);
    }
    await upsertInvoiceMapping(context, documentId, source, importResult.duplicate);
  }
  return { documentId, paymentsRecorded };
}

async function upsertInvoiceMapping(
  context: Context,
  documentId: string,
  invoice: HoldedInvoice,
  duplicate: boolean
): Promise<void> {
  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    localId: documentId,
    externalId: invoice.id,
    metadata: {
      direction: 'inbound',
      invoiceNumber: trimToUndefined(invoice.document_number ?? undefined) ?? null,
      status: invoice.status ?? null,
      contactId: trimToUndefined(invoice.contact_id ?? undefined) ?? null,
      /** The paid amount whose payments are recorded. */
      paymentsTotal: String(invoice.payments_total ?? '0'),
      duplicate,
    },
  });
}

/** Records each payment in the invoice's payment breakdown once, allocated to the document. */
async function recordPayments(context: Context, invoice: HoldedInvoice, documentId: string): Promise<number> {
  const currency = trimToUndefined(invoice.currency ?? undefined)?.toUpperCase();
  if (!currency || !paymentsTrackable(invoice)) {
    return 0;
  }
  const invoiceNumber = trimToUndefined(invoice.document_number ?? undefined);

  let recorded = 0;
  for (const payment of invoice.payments_detail ?? []) {
    const paymentId = trimToUndefined(payment.id);
    const units = toMinorUnits(payment.amount, PRECISION);
    if (!paymentId || units === undefined || units <= 0) {
      continue;
    }
    const existing = await context.mappings.findByExternal({
      system: SYSTEM,
      entity: ENTITY_PAYMENT,
      externalId: paymentId,
    });
    if (existing?.localId) {
      continue;
    }

    const amount = formatMinorUnits(units, PRECISION);
    const created = await context.payments.create({
      paymentDate:
        toDateOnly(payment.date ?? undefined) ?? toDateOnly(invoice.date ?? undefined) ?? dateOnly(Date.now()),
      amount,
      currency,
      direction: 'INCOMING',
      reference: `Holded payment for invoice ${invoiceNumber ?? invoice.id}`,
      externalRef: `holded:payment:${paymentId}`,
      allocations: [{ documentId, amount }],
    });

    await context.mappings.upsert({
      system: SYSTEM,
      entity: ENTITY_PAYMENT,
      localId: created.paymentId,
      externalId: paymentId,
      metadata: {
        holdedInvoiceId: invoice.id,
        allocatedDocumentId: documentId,
        amount,
        currency,
        duplicate: created.duplicate,
        allocationError: created.allocationError ?? null,
      },
    });
    recorded += 1;
  }
  return recorded;
}

async function resolveReceiverCompanyId(
  context: Context,
  client: HoldedClient,
  invoice: HoldedInvoice
): Promise<string | undefined> {
  const contactId = trimToUndefined(invoice.contact_id ?? undefined);
  if (!contactId) {
    return undefined;
  }

  const mapping = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_COMPANY,
    externalId: contactId,
  });
  if (mapping?.localId) {
    return mapping.localId;
  }

  let contact: HoldedContact | undefined;
  try {
    contact = await client.getContact(contactId);
  } catch (error) {
    // A deleted contact still has its name on the invoice.
    if (!(error instanceof HoldedApiError && error.status === 404)) {
      throw error;
    }
  }

  const email = trimToUndefined(contact?.email ?? undefined);
  const name =
    trimToUndefined(contact?.name ?? undefined) ??
    trimToUndefined(contact?.trade_name ?? undefined) ??
    trimToUndefined(invoice.contact_name ?? undefined) ??
    `Holded contact ${contactId}`;

  let companyId: string | undefined;
  try {
    const companies = await context.data.listCompanies({ query: email ?? name, limit: 10 });
    const match = companies.items.find((company) => {
      if (email && company.email && company.email.toLowerCase() === email.toLowerCase()) {
        return true;
      }
      return company.name === name;
    });
    companyId = match?.id;
  } catch (searchError) {
    context.logger.warn('Company lookup failed; creating a new company.', {
      error: toErrorMessage(searchError),
    });
  }

  if (!companyId) {
    const address = contact?.bill_address;
    const created = await context.data.createCompany({
      name,
      email,
      phone: trimToUndefined(contact?.phone ?? undefined) ?? trimToUndefined(contact?.mobile ?? undefined),
      url: trimToUndefined(contact?.website ?? undefined),
      street: trimToUndefined(address?.address ?? undefined),
      zip: trimToUndefined(address?.postal_code ?? undefined),
      city: trimToUndefined(address?.city ?? undefined),
      state: trimToUndefined(address?.province ?? undefined),
      countryIso: trimToUndefined(address?.country_code ?? undefined)?.toUpperCase(),
      vatId: trimToUndefined(contact?.vat_number ?? undefined),
      taxNumber: trimToUndefined(contact?.code ?? undefined),
    });
    companyId = created.companyId;
  }

  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_COMPANY,
    localId: companyId,
    externalId: contactId,
    metadata: {
      contactName: name,
      contactEmail: email ?? null,
    },
  });

  return companyId;
}

interface DocumentAmounts {
  net?: number;
  tax?: number;
  total?: number;
}

/** Net is the line subtotal less discounts; tax and total are Holded's own totals. */
function documentAmounts(invoice: HoldedInvoice): DocumentAmounts {
  const subtotal = toMinorUnits(invoice.subtotal, PRECISION);
  const discount = toMinorUnits(invoice.discount, PRECISION) ?? 0;
  return {
    net: subtotal !== undefined ? subtotal - discount : undefined,
    tax: toMinorUnits(invoice.tax, PRECISION),
    total: toMinorUnits(invoice.total, PRECISION),
  };
}

interface LineFigures {
  line: HoldedInvoiceLine;
  /** Price x units less the line discount, in minor units. */
  net?: number;
  /** The line's tax rate; unknown when it has more than one tax. */
  rate?: number;
}

function lineFigures(line: HoldedInvoiceLine): LineFigures {
  const price = firstFinite(line.price);
  const units = firstFinite(line.units);
  const discount = firstFinite(line.discount) ?? 0;
  const net =
    price !== undefined && units !== undefined
      ? toMinorUnits(price * units * (1 - discount / 100), PRECISION)
      : undefined;
  let rate: number | undefined;
  if (line.supplied) {
    rate = 0;
  } else if ((line.taxes ?? []).length <= 1) {
    rate = firstFinite(line.tax) ?? 0;
  }
  return { line, net, rate };
}

/** The line tax amount at its rate, in minor units. */
function lineTax(figures: LineFigures): number | undefined {
  return figures.net !== undefined && figures.rate !== undefined
    ? Math.round((figures.net * figures.rate) / 100)
    : undefined;
}

function sum(values: Array<number | undefined>): number | undefined {
  let total = 0;
  for (const value of values) {
    if (value === undefined) {
      return undefined;
    }
    total += value;
  }
  return total;
}

/**
 * Line items. Holded gives prices and rates, not line amounts, so the
 * computed line amounts are only sent when they add up to the invoice's own
 * net amount (and tax amount, for the line taxes).
 */
function buildLineItems(invoice: HoldedInvoice, amounts: DocumentAmounts): StructuredLineItemInput[] | undefined {
  const figures = (invoice.lines ?? []).map(lineFigures);
  if (figures.length === 0) {
    return undefined;
  }
  const netsMatch = amounts.net !== undefined && sum(figures.map((entry) => entry.net)) === amounts.net;
  const taxesMatch = netsMatch && amounts.tax !== undefined && sum(figures.map(lineTax)) === amounts.tax;

  return figures.map((entry) => {
    const price = firstFinite(entry.line.price);
    const tax = taxesMatch ? lineTax(entry) : undefined;
    return {
      name: trimToUndefined(entry.line.name ?? undefined) ?? trimToUndefined(entry.line.description ?? undefined),
      quantity: firstFinite(entry.line.units),
      unitAmount: price !== undefined ? String(price) : undefined,
      taxPercentage: entry.rate,
      netAmount: netsMatch && entry.net !== undefined ? formatMinorUnits(entry.net, PRECISION) : undefined,
      taxAmount: tax !== undefined ? formatMinorUnits(tax, PRECISION) : undefined,
      totalAmount: tax !== undefined && entry.net !== undefined ? formatMinorUnits(entry.net + tax, PRECISION) : undefined,
    };
  });
}

/**
 * Tax breakdown per rate, only sent when it is exact: every line has one
 * known rate, the line amounts add up to the invoice net amount, and the tax
 * per rate adds up to the invoice tax amount. Anything else (several taxes on
 * a line, equivalence surcharge, withholding counted in the tax) is left to
 * the invoice totals.
 */
function buildTaxItems(invoice: HoldedInvoice, amounts: DocumentAmounts): StructuredTaxItemInput[] | undefined {
  const figures = (invoice.lines ?? []).map(lineFigures);
  if (!amounts.tax || amounts.net === undefined || figures.length === 0) {
    return undefined;
  }
  if (sum(figures.map((entry) => entry.net)) !== amounts.net) {
    return undefined;
  }
  const groups = new Map<number, number>();
  for (const entry of figures) {
    if (entry.rate === undefined || entry.net === undefined) {
      return undefined;
    }
    if (entry.rate > 0) {
      groups.set(entry.rate, (groups.get(entry.rate) ?? 0) + entry.net);
    }
  }
  const taxGroups = [...groups.entries()].map(([rate, net]) => ({ rate, net, tax: Math.round((net * rate) / 100) }));
  if (taxGroups.length === 0 || taxGroups.reduce((total, group) => total + group.tax, 0) !== amounts.tax) {
    return undefined;
  }
  return taxGroups.map((group) => ({
    taxPercentage: group.rate,
    netAmount: formatMinorUnits(group.net, PRECISION),
    taxAmount: formatMinorUnits(group.tax, PRECISION),
  }));
}

function pdfFileName(base: string): string {
  return `${base.replace(/[\\/:*?"<>|]+/g, '-')}.pdf`;
}

function dateOnly(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  return dateOnly(Date.parse(`${date}T00:00:00Z`) + days * 86400 * 1000);
}

function isDateOnly(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}
