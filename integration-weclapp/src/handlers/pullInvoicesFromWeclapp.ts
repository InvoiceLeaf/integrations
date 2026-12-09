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
  toDateOnlyFromTimestamp,
  toErrorMessage,
  trimToUndefined,
} from '@invoiceleaf/integration-sdk';
import type { InvoiceImportResult, SyncFailure, WeclappIntegrationConfig, WeclappSyncState } from '../types.js';
import type {
  WeclappClient,
  WeclappCurrency,
  WeclappParty,
  WeclappSalesInvoice,
  WeclappSalesOpenItem,
  WeclappTax,
} from '../weclapp/client.js';
import { ISSUED_STATUSES } from '../weclapp/client.js';
import { createWeclappClient, SYSTEM } from '../weclapp/connection.js';
import { decimalString, roundCents, subtractDecimals, sumDecimals } from '../weclapp/amounts.js';

const ENTITY_INVOICE = 'invoice';
const ENTITY_COMPANY = 'company';
const ENTITY_PAYMENT = 'payment';
const INVOICES_STATE_KEY = 'weclapp:invoicesLastModifiedAt';
const OPEN_ITEMS_STATE_KEY = 'weclapp:openItemsLastModifiedAt';
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOOKBACK_DAYS = 90;
const DEFAULT_MAX_PER_RUN = 100;
const MAX_REPORTED_FAILURES = 25;

type Context = IntegrationContext<WeclappIntegrationConfig>;
type Result = Omit<InvoiceImportResult, 'success' | 'message' | 'error'>;

interface Lookups {
  taxes: () => Promise<Map<string, WeclappTax>>;
  currencies: () => Promise<Map<string, WeclappCurrency>>;
  companyCurrencyId: () => Promise<string | undefined>;
}

/**
 * Two passes, each with its own lastModifiedDate checkpoint:
 * 1. issued sales invoices changed since the checkpoint are imported (with the
 *    payments already applied to them);
 * 2. sales open items changed since the checkpoint are read for payment
 *    applications, so payments added after the import are recorded too.
 */
export const pullInvoicesFromWeclapp: IntegrationHandler<
  ScheduleInput,
  InvoiceImportResult,
  WeclappIntegrationConfig
> = async (_input, context: Context): Promise<InvoiceImportResult> => {
  const startedAt = new Date().toISOString();
  const failures: SyncFailure[] = [];
  const result: Result = {
    startedAt,
    completedAt: startedAt,
    processed: 0,
    imported: 0,
    skipped: 0,
    openItemsProcessed: 0,
    paymentsRecorded: 0,
    failed: 0,
    failures,
    checkpointUpdated: false,
  };

  try {
    const client = await createWeclappClient(context);
    const lookbackDays = toBoundedInt(context.config.initialSyncLookbackDays, DEFAULT_LOOKBACK_DAYS, 1, 730);
    const maxPerRun = toBoundedInt(context.config.maxInvoicesPerRun, DEFAULT_MAX_PER_RUN, 1, 500);
    const attachPdf = context.config.attachProviderPdf ?? true;
    const fallbackCursor = Date.now() - lookbackDays * DAY_MS;

    const lookups: Lookups = {
      taxes: once(async () => new Map((await client.listTaxes()).map((tax) => [tax.id, tax]))),
      currencies: once(async () => new Map((await client.listCurrencies()).map((currency) => [currency.id, currency]))),
      companyCurrencyId: once(async () => (await client.getCompanyCurrency())?.id),
    };

    const invoiceCursor = await readCursor(context, INVOICES_STATE_KEY, fallbackCursor);
    const invoicesDone = await importInvoices(context, client, lookups, result, {
      cursor: invoiceCursor,
      maxPerRun,
      attachPdf,
    });
    if (await writeCursor(context, INVOICES_STATE_KEY, invoiceCursor, invoicesDone)) {
      result.checkpointUpdated = true;
    }

    const openItemCursor = await readCursor(context, OPEN_ITEMS_STATE_KEY, fallbackCursor);
    const openItemsDone = await syncOpenItemPayments(context, client, result, { cursor: openItemCursor, maxPerRun });
    if (await writeCursor(context, OPEN_ITEMS_STATE_KEY, openItemCursor, openItemsDone)) {
      result.checkpointUpdated = true;
    }

    return {
      ...result,
      completedAt: new Date().toISOString(),
      success: result.failed === 0,
      message:
        result.failed === 0
          ? `Imported ${result.imported} weclapp invoice(s) and recorded ${result.paymentsRecorded} payment(s).`
          : `Synced weclapp invoices with ${result.failed} failure(s).`,
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('weclapp invoice import run failed', { error: message });
    return {
      ...result,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

/** Run a loader at most once; later calls share its promise. */
function once<T>(load: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | undefined;
  return () => (promise ??= load());
}

async function readCursor(context: Context, key: string, fallback: number): Promise<number> {
  try {
    const state = await context.state.get<WeclappSyncState>(key);
    if (state && Number.isFinite(state.lastModifiedDate) && state.lastModifiedDate > 0) {
      return state.lastModifiedDate;
    }
  } catch (stateError) {
    context.logger.warn('Could not read the weclapp sync checkpoint; using the lookback window.', {
      key,
      error: toErrorMessage(stateError),
    });
  }
  return fallback;
}

async function writeCursor(context: Context, key: string, previous: number, next: number): Promise<boolean> {
  if (next <= previous) {
    return false;
  }
  try {
    await context.state.set<WeclappSyncState>(key, { lastModifiedDate: next });
    return true;
  } catch (stateError) {
    context.logger.warn('Could not persist the weclapp sync checkpoint.', { key, error: toErrorMessage(stateError) });
    return false;
  }
}

/**
 * The oldest changes first, up to `max` entries plus any further entries
 * with the same lastModifiedDate as the last one taken. Entries sharing a
 * timestamp are never split across runs, so the checkpoint (compared with
 * `lastModifiedDate-gt`) can always move past the batch.
 */
function takeBatch<T extends { lastModifiedDate: number }>(entries: T[], max: number): T[] {
  const sorted = [...entries].sort((a, b) => a.lastModifiedDate - b.lastModifiedDate);
  if (sorted.length <= max) {
    return sorted;
  }
  const boundary = sorted[max - 1]!.lastModifiedDate;
  return sorted.filter((entry) => entry.lastModifiedDate <= boundary);
}

/**
 * Tracks how far the checkpoint may move: up to the last entry of the fully
 * processed prefix, and always below the first entry that failed (the filter
 * is `lastModifiedDate-gt`).
 */
class CursorTracker {
  private lastDone: number;
  private firstPending: number | undefined;

  constructor(start: number) {
    this.lastDone = start;
  }

  done(lastModifiedDate: number): void {
    if (this.firstPending === undefined) {
      this.lastDone = Math.max(this.lastDone, lastModifiedDate);
    }
  }

  pending(lastModifiedDate: number): void {
    this.firstPending ??= lastModifiedDate;
  }

  get value(): number {
    return this.firstPending === undefined ? this.lastDone : Math.min(this.lastDone, this.firstPending - 1);
  }
}

function recordFailure(context: Context, result: Result, externalId: string, error: unknown, message: string): void {
  result.failed += 1;
  if (result.failures.length < MAX_REPORTED_FAILURES) {
    result.failures.push({ externalId, reason: toErrorMessage(error) });
  }
  context.logger.error(message, { externalId, error: toErrorMessage(error) });
}

async function importInvoices(
  context: Context,
  client: WeclappClient,
  lookups: Lookups,
  result: Result,
  options: { cursor: number; maxPerRun: number; attachPdf: boolean }
): Promise<number> {
  const { invoices, parties } = await client.listIssuedSalesInvoicesModifiedSince(options.cursor, options.maxPerRun);
  const batch = takeBatch(invoices, options.maxPerRun);
  const tracker = new CursorTracker(options.cursor);

  // Decide first, so the open items of all new invoices load in one request.
  const toImport = new Set<string>();
  const lookupErrors = new Map<string, unknown>();
  for (const invoice of batch) {
    if (!isImportable(invoice)) {
      continue;
    }
    try {
      const existing = await context.mappings.findByExternal({
        system: SYSTEM,
        entity: ENTITY_INVOICE,
        externalId: invoice.id,
      });
      if (!existing?.localId) {
        toImport.add(invoice.id);
      }
    } catch (error) {
      lookupErrors.set(invoice.id, error);
    }
  }
  const openItemsByInvoice = new Map<string, WeclappSalesOpenItem[]>();
  if (toImport.size > 0) {
    for (const openItem of await client.listSalesOpenItemsForInvoices([...toImport])) {
      // Guard against a filter the API ignored: only keep the requested invoices.
      if (openItem.salesInvoiceId && toImport.has(openItem.salesInvoiceId)) {
        const list = openItemsByInvoice.get(openItem.salesInvoiceId) ?? [];
        list.push(openItem);
        openItemsByInvoice.set(openItem.salesInvoiceId, list);
      }
    }
  }

  for (const invoice of batch) {
    result.processed += 1;
    try {
      if (lookupErrors.has(invoice.id)) {
        throw lookupErrors.get(invoice.id);
      }
      if (!toImport.has(invoice.id)) {
        result.skipped += 1;
        tracker.done(invoice.lastModifiedDate);
        continue;
      }
      const openItems = openItemsByInvoice.get(invoice.id) ?? [];
      const mapping = await importInvoice(context, client, lookups, invoice, {
        party: invoice.customerId ? parties.get(invoice.customerId) : undefined,
        openItems,
        attachPdf: options.attachPdf,
      });
      result.imported += 1;
      tracker.done(invoice.lastModifiedDate);
      for (const openItem of openItems) {
        try {
          result.paymentsRecorded += await recordOpenItemPayments(context, openItem, mapping);
        } catch (paymentError) {
          // The open item pass of this or a later run records it.
          context.logger.warn('Could not record a payment of an imported weclapp invoice.', {
            invoiceId: invoice.id,
            openItemId: openItem.id,
            error: toErrorMessage(paymentError),
          });
        }
      }
    } catch (error) {
      tracker.pending(invoice.lastModifiedDate);
      recordFailure(context, result, invoice.id, error, 'weclapp invoice import failed');
    }
  }
  return tracker.value;
}

async function syncOpenItemPayments(
  context: Context,
  client: WeclappClient,
  result: Result,
  options: { cursor: number; maxPerRun: number }
): Promise<number> {
  const openItems = await client.listSalesOpenItemsModifiedSince(options.cursor, options.maxPerRun);
  const tracker = new CursorTracker(options.cursor);

  for (const openItem of takeBatch(openItems, options.maxPerRun)) {
    result.openItemsProcessed += 1;
    try {
      // Open items of invoices that are not imported (yet) are skipped; the
      // import loads the open items of each invoice it imports.
      const mapping = openItem.salesInvoiceId
        ? await context.mappings.findByExternal({
            system: SYSTEM,
            entity: ENTITY_INVOICE,
            externalId: openItem.salesInvoiceId,
          })
        : null;
      if (mapping?.localId) {
        result.paymentsRecorded += await recordOpenItemPayments(context, openItem, mapping);
      }
      tracker.done(openItem.lastModifiedDate);
    } catch (error) {
      tracker.pending(openItem.lastModifiedDate);
      recordFailure(context, result, `openItem:${openItem.id}`, error, 'weclapp payment sync failed');
    }
  }
  return tracker.value;
}

function isImportable(invoice: WeclappSalesInvoice): boolean {
  return ISSUED_STATUSES.includes(invoice.status ?? '') && invoice.salesInvoiceType !== 'CREDIT_NOTE';
}

async function importInvoice(
  context: Context,
  client: WeclappClient,
  lookups: Lookups,
  invoice: WeclappSalesInvoice,
  options: { party: WeclappParty | undefined; openItems: WeclappSalesOpenItem[]; attachPdf: boolean }
): Promise<MappingRecord> {
  const invoiceNumber = trimToUndefined(invoice.invoiceNumber) ?? invoice.id;
  const currencyName = trimToUndefined(
    invoice.recordCurrencyId ? (await lookups.currencies()).get(invoice.recordCurrencyId)?.name : undefined
  )?.toUpperCase();
  const currency = currencyName && /^[A-Z]{3}$/.test(currencyName) ? currencyName : undefined;
  const inCompanyCurrency = !!invoice.recordCurrencyId && invoice.recordCurrencyId === (await lookups.companyCurrencyId());
  const taxes = await lookups.taxes();
  const receiverId = await resolveReceiverCompanyId(context, invoice, options.party);

  // Attach the weclapp PDF when enabled; a download failure downgrades to a
  // document without a file, not an import failure.
  let contentBase64: string | undefined;
  if (options.attachPdf) {
    try {
      contentBase64 = await client.downloadSalesInvoicePdf(invoice.id);
    } catch (pdfError) {
      context.logger.warn('weclapp invoice PDF download failed; importing without the file.', {
        invoiceId: invoice.id,
        error: toErrorMessage(pdfError),
      });
    }
  }

  // Created fully structured from the API data; skips OCR/AI processing.
  const created = await context.data.createStructuredDocument({
    source: SYSTEM,
    externalRef: `${SYSTEM}:invoice:${invoice.id}`,
    description: `Imported from weclapp invoice ${invoiceNumber}`,
    invoiceId: trimToUndefined(invoice.invoiceNumber),
    invoiceDate: toDateOnlyFromTimestamp(invoice.invoiceDate),
    dueDate: toDateOnlyFromTimestamp(invoice.dueDate),
    currency,
    accountingType: 'RECEIVABLE',
    receiverId,
    netAmount: decimalString(invoice.netAmount),
    taxAmount: decimalString(invoice.vatAmount),
    totalAmount: decimalString(invoice.grossAmount),
    // The open items hold what is still unpaid; without one (not booked yet)
    // the whole invoice is due.
    amountDue:
      options.openItems.length > 0
        ? sumDecimals(options.openItems.map((openItem) => openItem.amountOpen))
        : decimalString(invoice.grossAmount),
    lineItems: buildLineItems(invoice, taxes),
    taxItems: buildTaxItems(invoice, taxes),
    fileName: contentBase64 ? `${invoiceNumber}.pdf` : undefined,
    contentType: contentBase64 ? 'application/pdf' : undefined,
    contentBase64,
  });

  const mapping: MappingRecord = {
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    localId: created.documentId,
    externalId: invoice.id,
    metadata: {
      direction: 'inbound',
      invoiceNumber,
      weclappStatus: invoice.status ?? null,
      customerId: invoice.customerId ?? null,
      currency: currency ?? null,
      inCompanyCurrency,
      duplicate: created.duplicate,
    },
  };
  await context.mappings.upsert(mapping);

  await context.data.patchDocumentIntegrationMeta({
    documentId: created.documentId,
    system: SYSTEM,
    externalId: invoice.id,
    status: 'synced',
    lastSyncedAt: new Date().toISOString(),
    metadata: {
      weclappInvoiceId: invoice.id,
      invoiceNumber,
      weclappStatus: invoice.status ?? null,
      direction: 'inbound',
      duplicate: created.duplicate,
    },
  });

  return mapping;
}

interface PricedLine {
  name: string;
  quantity?: string;
  unitPrice?: string;
  netAmount?: string;
  grossAmount?: string;
  taxId?: string;
}

function pricedLines(invoice: WeclappSalesInvoice): PricedLine[] {
  const lines: PricedLine[] = [];
  for (const item of invoice.salesInvoiceItems ?? []) {
    lines.push({
      name: trimToUndefined(item.title) ?? `Position ${item.positionNumber ?? lines.length + 1}`,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      netAmount: item.netAmount,
      grossAmount: item.grossAmount,
      taxId: item.taxId,
    });
  }
  for (const item of invoice.shippingCostItems ?? []) {
    lines.push({
      name: 'Shipping',
      unitPrice: item.unitPrice,
      netAmount: item.netAmount,
      grossAmount: item.grossAmount,
      taxId: item.taxId,
    });
  }
  // Text-only positions carry no amounts.
  return lines.filter((line) => firstFinite(line.netAmount) !== undefined);
}

function buildLineItems(invoice: WeclappSalesInvoice, taxes: Map<string, WeclappTax>): StructuredLineItemInput[] | undefined {
  // In a GROSS sales channel `unitPrice` includes VAT, so it is not passed as the net unit price.
  const netPrices = (invoice.salesChannel ?? '').startsWith('NET');
  const items = pricedLines(invoice).map((line) => ({
    name: line.name,
    quantity: decimalString(line.quantity),
    unitAmount: netPrices ? decimalString(line.unitPrice) : undefined,
    taxPercentage: line.taxId ? firstFinite(taxes.get(line.taxId)?.taxValue) : undefined,
    netAmount: decimalString(line.netAmount),
    taxAmount: subtractDecimals(line.grossAmount, line.netAmount),
    totalAmount: decimalString(line.grossAmount),
  }));
  return items.length > 0 ? items : undefined;
}

/**
 * VAT breakdown per tax. With one tax the invoice totals are exact. With
 * several the lines are summed per tax, which is only exact without a header
 * discount or surcharge.
 */
function buildTaxItems(invoice: WeclappSalesInvoice, taxes: Map<string, WeclappTax>): StructuredTaxItemInput[] | undefined {
  const lines = pricedLines(invoice);
  const groups = new Map<string, { tax: WeclappTax; rate: number; lines: PricedLine[] }>();
  for (const line of lines) {
    const tax = line.taxId ? taxes.get(line.taxId) : undefined;
    const rate = firstFinite(tax?.taxValue);
    if (!tax || rate === undefined) {
      return undefined;
    }
    const group = groups.get(tax.id) ?? { tax, rate, lines: [] };
    group.lines.push(line);
    groups.set(tax.id, group);
  }
  if (groups.size === 0) {
    return undefined;
  }
  if (groups.size === 1) {
    const [group] = [...groups.values()];
    return [
      {
        name: trimToUndefined(group!.tax.name) ?? `${group!.rate}%`,
        taxPercentage: group!.rate,
        netAmount: decimalString(invoice.netAmount),
        taxAmount: decimalString(invoice.vatAmount),
      },
    ];
  }
  if (firstFinite(invoice.headerDiscount) || firstFinite(invoice.headerSurcharge)) {
    return undefined;
  }
  return [...groups.values()].map((group) => ({
    name: trimToUndefined(group.tax.name) ?? `${group.rate}%`,
    taxPercentage: group.rate,
    netAmount: sumDecimals(group.lines.map((line) => line.netAmount)),
    taxAmount: roundCents(
      group.lines.reduce((sum, line) => sum + (firstFinite(subtractDecimals(line.grossAmount, line.netAmount)) ?? 0), 0)
    ).toFixed(2),
  }));
}

async function resolveReceiverCompanyId(
  context: Context,
  invoice: WeclappSalesInvoice,
  party: WeclappParty | undefined
): Promise<string | undefined> {
  const customerId = trimToUndefined(invoice.customerId);
  const address = invoice.recordAddress ?? {};
  const personName = (first?: string, last?: string) => trimToUndefined([first, last].filter(Boolean).join(' '));
  const name =
    trimToUndefined(party?.company) ??
    personName(party?.firstName, party?.lastName) ??
    trimToUndefined(address.company) ??
    personName(address.firstName, address.lastName);
  const email = trimToUndefined(party?.email);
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
    const created = await context.data.createCompany({
      name: name ?? email ?? `weclapp customer ${customerId}`,
      email,
      street: trimToUndefined(address.street1),
      addressLine2: trimToUndefined(address.street2),
      zip: trimToUndefined(address.zipcode),
      city: trimToUndefined(address.city),
      countryIso: trimToUndefined(address.countryCode),
    });
    companyId = created.companyId;
  }

  if (customerId) {
    await context.mappings.upsert({
      system: SYSTEM,
      entity: ENTITY_COMPANY,
      localId: companyId,
      externalId: customerId,
      metadata: {
        customerName: name ?? null,
        customerEmail: email ?? null,
      },
    });
  }

  return companyId;
}

/**
 * Record each payment application of a sales open item as an incoming
 * payment allocated to the imported document. Returns the number recorded.
 */
async function recordOpenItemPayments(
  context: Context,
  openItem: WeclappSalesOpenItem,
  invoiceMapping: MappingRecord
): Promise<number> {
  const applications = (openItem.paymentApplications ?? []).filter(
    (application) => (firstFinite(application.amountApplied) ?? 0) > 0
  );
  if (applications.length === 0) {
    return 0;
  }
  const currency = invoiceMapping.metadata?.currency;
  if (typeof currency !== 'string' || invoiceMapping.metadata?.inCompanyCurrency !== true) {
    // The API does not document which currency the applied amounts are in
    // for foreign-currency invoices, so only company-currency invoices get
    // their payments recorded.
    context.logger.info('Skipping payments of a weclapp invoice that is not in the company currency.', {
      invoiceId: invoiceMapping.externalId,
      openItemId: openItem.id,
    });
    return 0;
  }

  let recorded = 0;
  for (const application of applications) {
    const existing = await context.mappings.findByExternal({
      system: SYSTEM,
      entity: ENTITY_PAYMENT,
      externalId: application.id,
    });
    if (existing?.localId) {
      continue;
    }
    const amount = decimalString(application.amountApplied)!;
    const created = await context.payments.create({
      paymentDate: toDateOnlyFromTimestamp(application.createdDate) ?? new Date().toISOString().slice(0, 10),
      amount,
      currency,
      direction: 'INCOMING',
      reference: `weclapp open item ${openItem.openItemNumber ?? openItem.id}`,
      externalRef: `${SYSTEM}:payment:${application.id}`,
      allocations: [{ documentId: invoiceMapping.localId, amount }],
    });
    await context.mappings.upsert({
      system: SYSTEM,
      entity: ENTITY_PAYMENT,
      localId: created.paymentId,
      externalId: application.id,
      metadata: {
        weclappOpenItemId: openItem.id,
        weclappInvoiceId: invoiceMapping.externalId,
        allocatedDocumentId: invoiceMapping.localId,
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
