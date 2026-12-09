import type {
  IntegrationContext,
  IntegrationHandler,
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
  InvoiceImportResult,
  InvoiceNinjaIntegrationConfig,
  InvoiceNinjaInvoiceSyncState,
  SyncFailure,
} from '../types.js';
import type {
  InvoiceNinjaClient as InvoiceNinjaClientRecord,
  InvoiceNinjaInvoice,
  InvoiceNinjaLineItem,
  InvoiceNinjaPayment,
  InvoiceNinjaStatics,
} from '../invoiceninja/client.js';
import {
  INVOICE_STATUS,
  InvoiceNinjaClient,
  PAYMENT_STATUS,
  normalizeBaseUrl,
} from '../invoiceninja/client.js';
import { formatMinorUnits, toDecimalString, toMinorUnits } from '../invoiceninja/money.js';

const SYSTEM = 'invoiceninja';
const ENTITY_INVOICE = 'invoice';
const ENTITY_COMPANY = 'company';
const ENTITY_PAYMENT = 'payment';
const SYNC_STATE_KEY = 'invoiceninja:invoicesCheckpoint';
const DEFAULT_LOOKBACK_DAYS = 90;
const DEFAULT_MAX_INVOICES_PER_RUN = 50;
const PAGE_SIZE = 50;
const MAX_PAGES_PER_RUN = 20;
const MAX_REPORTED_FAILURES = 25;
const DEFAULT_PRECISION = 2;

const IMPORTABLE_STATUSES = new Set<string>([INVOICE_STATUS.SENT, INVOICE_STATUS.PARTIAL, INVOICE_STATUS.PAID]);
const VOID_PAYMENT_STATUSES = new Set<string>([PAYMENT_STATUS.CANCELLED, PAYMENT_STATUS.FAILED]);

type Context = IntegrationContext<InvoiceNinjaIntegrationConfig>;

interface Currency {
  code: string;
  precision: number;
}

/** Currencies and countries from `/statics`, loaded once per run and only when needed. */
class ReferenceData {
  private readonly client: InvoiceNinjaClient;
  private statics: Promise<InvoiceNinjaStatics> | undefined;

  constructor(client: InvoiceNinjaClient) {
    this.client = client;
  }

  private load(): Promise<InvoiceNinjaStatics> {
    this.statics ??= this.client.getStatics();
    return this.statics;
  }

  async currency(id: string | number | undefined): Promise<Currency | undefined> {
    const key = id === undefined || id === null ? '' : String(id).trim();
    if (!key) {
      return undefined;
    }
    const entry = (await this.load()).currencies?.find((currency) => String(currency.id) === key);
    const code = trimToUndefined(entry?.code);
    if (!code) {
      return undefined;
    }
    const precision = firstFinite(entry?.precision);
    return {
      code: code.toUpperCase(),
      precision: precision !== undefined && precision >= 0 && precision <= 4 ? Math.floor(precision) : DEFAULT_PRECISION,
    };
  }

  async countryIso(id: string | number | undefined): Promise<string | undefined> {
    const key = id === undefined || id === null ? '' : String(id).trim();
    if (!key) {
      return undefined;
    }
    const entry = (await this.load()).countries?.find((country) => String(country.id) === key);
    return trimToUndefined(entry?.iso_3166_2)?.toUpperCase();
  }
}

export const pullInvoicesFromInvoiceNinja: IntegrationHandler<
  ScheduleInput,
  InvoiceImportResult,
  InvoiceNinjaIntegrationConfig
> = async (_input, context: Context): Promise<InvoiceImportResult> => {
  const startedAt = new Date().toISOString();
  const failures: SyncFailure[] = [];

  const resultBase: Omit<InvoiceImportResult, 'success' | 'message' | 'error'> = {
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
    const baseUrl = normalizeBaseUrl(context.config.baseUrl);
    const apiToken = await context.credentials.getApiKey(SYSTEM);
    const client = new InvoiceNinjaClient(apiToken, baseUrl);
    const reference = new ReferenceData(client);

    const lookbackDays = toBoundedInt(context.config.initialSyncLookbackDays, DEFAULT_LOOKBACK_DAYS, 1, 3650);
    const maxImports = toBoundedInt(context.config.maxInvoicesPerRun, DEFAULT_MAX_INVOICES_PER_RUN, 1, 500);
    const attachPdf = context.config.attachInvoicePdf ?? true;

    let checkpoint = Math.floor(Date.now() / 1000) - lookbackDays * 86400;
    try {
      const syncState = await context.state.get<InvoiceNinjaInvoiceSyncState>(SYNC_STATE_KEY);
      if (syncState && Number.isFinite(syncState.lastUpdatedAt) && syncState.lastUpdatedAt > 0) {
        checkpoint = syncState.lastUpdatedAt;
      }
    } catch (stateError) {
      context.logger.warn('Could not read Invoice Ninja sync checkpoint; using the lookback window.', {
        key: SYNC_STATE_KEY,
        error: toErrorMessage(stateError),
      });
    }

    // Invoice Ninja only pages by offset, and paging deeper while invoices
    // change can skip rows. So once a page is fully processed the list is
    // requested again from page 1 with the advanced checkpoint. Deeper pages
    // are only read while the checkpoint cannot move (invoices with the same
    // timestamp, or a failure), and then the stored checkpoint stays behind
    // anything a shifted page could have skipped.
    let queryFrom = checkpoint;
    let advancedTo = checkpoint;
    let page = 1;
    let blocked = false;
    let capReached = false;
    const processedAt = new Map<string, number>();

    for (let fetched = 0; fetched < MAX_PAGES_PER_RUN && !capReached; fetched += 1) {
      const list = await client.listInvoices({ updatedSince: queryFrom, page, perPage: PAGE_SIZE });
      const invoices = list.data ?? [];

      for (const invoice of invoices) {
        if (processedAt.get(invoice.id) === invoice.updated_at) {
          continue;
        }
        processedAt.set(invoice.id, invoice.updated_at);
        resultBase.processed += 1;
        try {
          const outcome = await syncInvoice(context, client, reference, invoice, attachPdf);
          if (outcome.imported) {
            resultBase.imported += 1;
          } else {
            resultBase.skipped += 1;
          }
          resultBase.paymentsRecorded += outcome.paymentsRecorded;
          if (!blocked && Number.isFinite(invoice.updated_at)) {
            advancedTo = Math.max(advancedTo, invoice.updated_at);
          }
          if (outcome.imported && resultBase.imported >= maxImports) {
            capReached = true;
            break;
          }
        } catch (error) {
          // The checkpoint stays before this invoice so the next run retries
          // it; everything after it is deduplicated by its mapping.
          blocked = true;
          resultBase.failed += 1;
          if (failures.length < MAX_REPORTED_FAILURES) {
            failures.push({ externalId: invoice.id, reason: toErrorMessage(error) });
          }
          context.logger.error('Invoice Ninja invoice import failed', {
            invoiceId: invoice.id,
            error: toErrorMessage(error),
          });
        }
      }

      if (capReached || invoices.length < PAGE_SIZE) {
        break;
      }
      if (!blocked && advancedTo > queryFrom) {
        queryFrom = advancedTo;
        page = 1;
      } else {
        page += 1;
      }
    }

    if (advancedTo > checkpoint) {
      try {
        await context.state.set<InvoiceNinjaInvoiceSyncState>(SYNC_STATE_KEY, { lastUpdatedAt: advancedTo });
        resultBase.checkpointUpdated = true;
      } catch (stateError) {
        context.logger.warn('Could not persist Invoice Ninja sync checkpoint.', {
          key: SYNC_STATE_KEY,
          error: toErrorMessage(stateError),
        });
      }
    }

    const completedAt = new Date().toISOString();
    return {
      ...resultBase,
      completedAt,
      success: resultBase.failed === 0,
      message:
        resultBase.failed === 0
          ? `Imported ${resultBase.imported} Invoice Ninja invoice(s) and recorded ${resultBase.paymentsRecorded} payment(s).`
          : `Imported Invoice Ninja invoices with ${resultBase.failed} failure(s).`,
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('Invoice Ninja invoice import run failed', { error: message });
    return {
      ...resultBase,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

/** Imports the invoice unless it is already mapped, then records its new payments. */
async function syncInvoice(
  context: Context,
  client: InvoiceNinjaClient,
  reference: ReferenceData,
  invoice: InvoiceNinjaInvoice,
  attachPdf: boolean
): Promise<{ imported: boolean; paymentsRecorded: number }> {
  const mapping = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    externalId: invoice.id,
  });
  let documentId = mapping?.localId;
  let imported = false;
  if (!documentId) {
    if (!isImportable(invoice)) {
      return { imported: false, paymentsRecorded: 0 };
    }
    documentId = await importInvoice(context, client, reference, invoice, attachPdf);
    imported = true;
  }
  const paymentsRecorded = await recordPayments(context, reference, invoice, documentId);
  return { imported, paymentsRecorded };
}

/** Sent, partially paid and paid invoices only: no drafts, cancelled, reversed, archived or deleted ones. */
function isImportable(invoice: InvoiceNinjaInvoice): boolean {
  return IMPORTABLE_STATUSES.has(String(invoice.status_id)) && !invoice.is_deleted && !invoice.archived_at;
}

async function importInvoice(
  context: Context,
  client: InvoiceNinjaClient,
  reference: ReferenceData,
  invoice: InvoiceNinjaInvoice,
  attachPdf: boolean
): Promise<string> {
  const currency = await reference.currency(invoice.client?.settings?.currency_id);
  if (!currency) {
    context.logger.warn('Invoice Ninja client has no known currency; importing the invoice without one.', {
      invoiceId: invoice.id,
    });
  }
  const precision = currency?.precision ?? DEFAULT_PRECISION;
  const invoiceNumber = trimToUndefined(invoice.number);
  const receiverId = await resolveReceiverCompanyId(context, reference, invoice.client);

  const total = toMinorUnits(invoice.amount, precision);
  const tax = toMinorUnits(invoice.total_taxes, precision);

  // A PDF download failure imports the invoice without the file instead of failing it.
  let contentBase64: string | undefined;
  if (attachPdf) {
    try {
      contentBase64 = await client.downloadInvoicePdf(invoice.id);
    } catch (pdfError) {
      context.logger.warn('Invoice Ninja invoice PDF download failed; importing without the file.', {
        invoiceId: invoice.id,
        error: toErrorMessage(pdfError),
      });
    }
  }

  const importResult = await context.data.createStructuredDocument({
    source: SYSTEM,
    externalRef: `invoiceninja:invoice:${invoice.id}`,
    description: `Imported from Invoice Ninja invoice ${invoiceNumber ?? invoice.id}`,
    invoiceId: invoiceNumber,
    invoiceDate: toDateOnly(invoice.date),
    dueDate: toDateOnly(invoice.due_date),
    currency: currency?.code,
    accountingType: 'RECEIVABLE',
    receiverId,
    netAmount: total !== undefined && tax !== undefined ? formatMinorUnits(total - tax, precision) : undefined,
    taxAmount: tax !== undefined ? formatMinorUnits(tax, precision) : undefined,
    totalAmount: total !== undefined ? formatMinorUnits(total, precision) : undefined,
    amountDue: toDecimalString(invoice.balance, precision),
    lineItems: buildLineItems(invoice, precision),
    taxItems: buildTaxItems(invoice, precision),
    fileName: contentBase64 ? pdfFileName(invoiceNumber ?? `invoiceninja-${invoice.id}`) : undefined,
    contentType: contentBase64 ? 'application/pdf' : undefined,
    contentBase64,
  });

  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    localId: importResult.documentId,
    externalId: invoice.id,
    metadata: {
      direction: 'inbound',
      invoiceNumber: invoiceNumber ?? null,
      statusId: String(invoice.status_id),
      clientId: trimToUndefined(invoice.client_id) ?? null,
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
      invoiceNinjaInvoiceId: invoice.id,
      invoiceNumber: invoiceNumber ?? null,
      statusId: String(invoice.status_id),
      direction: 'inbound',
      duplicate: importResult.duplicate,
    },
  });

  return importResult.documentId;
}

/**
 * Records each payment applied to the invoice once, allocated to the imported
 * document. One Invoice Ninja payment can pay several invoices, so each
 * (payment, invoice) pair is its own InvoiceLeaf payment for the amount
 * applied to that invoice, net of refunds.
 */
async function recordPayments(
  context: Context,
  reference: ReferenceData,
  invoice: InvoiceNinjaInvoice,
  documentId: string
): Promise<number> {
  let recorded = 0;
  for (const payment of invoice.payments ?? []) {
    if (payment.is_deleted || VOID_PAYMENT_STATUSES.has(String(payment.status_id))) {
      continue;
    }
    const applications = (payment.paymentables ?? []).filter(
      (paymentable) => paymentable.invoice_id === invoice.id && !paymentable.archived_at
    );
    if (applications.length === 0) {
      continue;
    }

    const externalId = `${payment.id}:${invoice.id}`;
    const existing = await context.mappings.findByExternal({
      system: SYSTEM,
      entity: ENTITY_PAYMENT,
      externalId,
    });
    if (existing?.localId) {
      continue;
    }

    const currency =
      (await reference.currency(invoice.client?.settings?.currency_id)) ??
      (await reference.currency(payment.currency_id));
    if (!currency) {
      context.logger.warn('Invoice Ninja payment has no known currency; not recorded.', {
        invoiceId: invoice.id,
        paymentId: payment.id,
      });
      continue;
    }

    let applied = 0;
    for (const application of applications) {
      applied +=
        (toMinorUnits(application.amount, currency.precision) ?? 0) -
        (toMinorUnits(application.refunded, currency.precision) ?? 0);
    }
    if (applied <= 0) {
      continue;
    }

    const amount = formatMinorUnits(applied, currency.precision);
    const created = await context.payments.create({
      paymentDate: paymentDate(payment, invoice),
      amount,
      currency: currency.code,
      direction: 'INCOMING',
      reference: trimToUndefined(payment.transaction_reference)
        ?? `Invoice Ninja payment ${trimToUndefined(payment.number) ?? payment.id}`,
      externalRef: `invoiceninja:payment:${payment.id}:${invoice.id}`,
      allocations: [{ documentId, amount }],
    });

    await context.mappings.upsert({
      system: SYSTEM,
      entity: ENTITY_PAYMENT,
      localId: created.paymentId,
      externalId,
      metadata: {
        invoiceNinjaPaymentId: payment.id,
        invoiceNinjaInvoiceId: invoice.id,
        allocatedDocumentId: documentId,
        amount,
        currency: currency.code,
        duplicate: created.duplicate,
        allocationError: created.allocationError ?? null,
      },
    });
    recorded += 1;
  }
  return recorded;
}

function paymentDate(payment: InvoiceNinjaPayment, invoice: InvoiceNinjaInvoice): string {
  return (
    toDateOnly(payment.date) ??
    (payment.created_at ? new Date(payment.created_at * 1000).toISOString().slice(0, 10) : undefined) ??
    toDateOnly(invoice.date) ??
    new Date().toISOString().slice(0, 10)
  );
}

async function resolveReceiverCompanyId(
  context: Context,
  reference: ReferenceData,
  client: InvoiceNinjaClientRecord | undefined
): Promise<string | undefined> {
  if (!client?.id) {
    return undefined;
  }

  const mapping = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_COMPANY,
    externalId: client.id,
  });
  if (mapping?.localId) {
    return mapping.localId;
  }

  const contact = client.contacts?.find((entry) => entry.is_primary) ?? client.contacts?.[0];
  const contactName = trimToUndefined([contact?.first_name, contact?.last_name].filter(Boolean).join(' '));
  const email = trimToUndefined(contact?.email);
  const name =
    trimToUndefined(client.display_name) ??
    trimToUndefined(client.name) ??
    contactName ??
    email ??
    `Invoice Ninja client ${client.id}`;

  let companyId: string | undefined;
  const query = email ?? name;
  try {
    const companies = await context.data.listCompanies({ query, limit: 10 });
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
    const created = await context.data.createCompany({
      name,
      email,
      phone: trimToUndefined(client.phone),
      url: trimToUndefined(client.website),
      street: trimToUndefined(client.address1),
      addressLine2: trimToUndefined(client.address2),
      zip: trimToUndefined(client.postal_code),
      city: trimToUndefined(client.city),
      state: trimToUndefined(client.state),
      countryIso: await reference.countryIso(client.country_id),
      vatId: trimToUndefined(client.vat_number),
    });
    companyId = created.companyId;
  }

  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_COMPANY,
    localId: companyId,
    externalId: client.id,
    metadata: {
      clientName: name,
      clientEmail: email ?? null,
    },
  });

  return companyId;
}

interface TaxRate {
  name: string | undefined;
  rate: number;
}

type TaxFields = Pick<
  InvoiceNinjaLineItem,
  'tax_name1' | 'tax_rate1' | 'tax_name2' | 'tax_rate2' | 'tax_name3' | 'tax_rate3'
>;

/** The non-zero taxes of a line item or of the invoice (up to three each). */
function taxRates(source: TaxFields): TaxRate[] {
  const rates: TaxRate[] = [];
  const slots: Array<[string | undefined, number | string | undefined]> = [
    [source.tax_name1, source.tax_rate1],
    [source.tax_name2, source.tax_rate2],
    [source.tax_name3, source.tax_rate3],
  ];
  for (const [name, value] of slots) {
    const rate = firstFinite(value);
    if (rate !== undefined && rate > 0) {
      rates.push({ name: trimToUndefined(name), rate });
    }
  }
  return rates;
}

interface LineAmounts {
  net?: number;
  tax?: number;
  total?: number;
}

/**
 * Line amounts in minor units. With exclusive taxes `line_total` is the net
 * amount; with inclusive taxes it already contains the tax.
 */
function lineAmounts(item: InvoiceNinjaLineItem, inclusiveTaxes: boolean, precision: number): LineAmounts {
  const lineTotal = toMinorUnits(item.line_total, precision);
  const tax = toMinorUnits(item.tax_amount, precision);
  const gross = toMinorUnits(item.gross_line_total, precision);
  if (lineTotal === undefined) {
    return { tax, total: gross };
  }
  if (inclusiveTaxes) {
    return { net: tax !== undefined ? lineTotal - tax : undefined, tax, total: lineTotal };
  }
  return { net: lineTotal, tax, total: gross ?? (tax !== undefined ? lineTotal + tax : undefined) };
}

function buildLineItems(invoice: InvoiceNinjaInvoice, precision: number): StructuredLineItemInput[] | undefined {
  const invoiceHasTaxes = taxRates(invoice).length > 0;
  const items: StructuredLineItemInput[] = [];
  for (const item of invoice.line_items ?? []) {
    // Optional items belong to quotes and never count towards an invoice.
    if (item.is_optional) {
      continue;
    }
    const amounts = lineAmounts(item, !!invoice.uses_inclusive_taxes, precision);
    const rates = taxRates(item);
    const productKey = trimToUndefined(item.product_key);
    const notes = trimToUndefined(item.notes);
    const unitCost = firstFinite(item.cost);
    items.push({
      name: productKey && notes && productKey !== notes ? `${productKey}: ${notes}` : (productKey ?? notes),
      quantity: firstFinite(item.quantity),
      unitAmount: unitCost !== undefined ? String(unitCost) : undefined,
      taxPercentage: rates.length > 0
        ? Math.round(rates.reduce((sum, rate) => sum + rate.rate, 0) * 10000) / 10000
        : invoiceHasTaxes ? undefined : 0,
      netAmount: amounts.net !== undefined ? formatMinorUnits(amounts.net, precision) : undefined,
      taxAmount: amounts.tax !== undefined ? formatMinorUnits(amounts.tax, precision) : undefined,
      totalAmount: amounts.total !== undefined ? formatMinorUnits(amounts.total, precision) : undefined,
    });
  }
  return items.length > 0 ? items : undefined;
}

/**
 * Tax breakdown per rate. Only sent when it is exact: one tax on the invoice
 * itself and none on the lines, or one tax per line (no invoice discount)
 * whose line taxes add up to the invoice tax total. Anything else (several
 * taxes on a line, surcharges, a mix) is left to the invoice totals.
 */
function buildTaxItems(invoice: InvoiceNinjaInvoice, precision: number): StructuredTaxItemInput[] | undefined {
  const totalTax = toMinorUnits(invoice.total_taxes, precision);
  const total = toMinorUnits(invoice.amount, precision);
  if (!totalTax || total === undefined) {
    return undefined;
  }
  const surcharges = [
    invoice.custom_surcharge1,
    invoice.custom_surcharge2,
    invoice.custom_surcharge3,
    invoice.custom_surcharge4,
  ];
  if (surcharges.some((value) => (firstFinite(value) ?? 0) !== 0)) {
    return undefined;
  }

  const lines = (invoice.line_items ?? []).filter((item) => !item.is_optional);
  const invoiceRates = taxRates(invoice);
  if (invoiceRates.length > 0) {
    if (invoiceRates.length === 1 && lines.every((item) => taxRates(item).length === 0)) {
      return [
        {
          name: invoiceRates[0]!.name,
          taxPercentage: invoiceRates[0]!.rate,
          netAmount: formatMinorUnits(total - totalTax, precision),
          taxAmount: formatMinorUnits(totalTax, precision),
        },
      ];
    }
    return undefined;
  }

  // An invoice discount lowers the taxed amount but not the line totals.
  if ((firstFinite(invoice.discount) ?? 0) !== 0) {
    return undefined;
  }
  const groups = new Map<string, { name: string | undefined; rate: number; net: number; tax: number }>();
  for (const item of lines) {
    const rates = taxRates(item);
    if (rates.length === 0) {
      continue;
    }
    if (rates.length > 1) {
      return undefined;
    }
    const amounts = lineAmounts(item, !!invoice.uses_inclusive_taxes, precision);
    if (amounts.net === undefined || amounts.tax === undefined) {
      return undefined;
    }
    const { name, rate } = rates[0]!;
    const key = `${rate}|${name ?? ''}`;
    const group = groups.get(key) ?? { name, rate, net: 0, tax: 0 };
    group.net += amounts.net;
    group.tax += amounts.tax;
    groups.set(key, group);
  }

  const taxGroups = [...groups.values()];
  if (taxGroups.length === 0 || taxGroups.reduce((sum, group) => sum + group.tax, 0) !== totalTax) {
    return undefined;
  }
  return taxGroups.map((group) => ({
    name: group.name,
    taxPercentage: group.rate,
    netAmount: formatMinorUnits(group.net, precision),
    taxAmount: formatMinorUnits(group.tax, precision),
  }));
}

function pdfFileName(base: string): string {
  return `${base.replace(/[\\/:*?"<>|]+/g, '-')}.pdf`;
}
