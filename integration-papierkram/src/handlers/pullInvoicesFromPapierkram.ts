import type {
  IntegrationContext,
  IntegrationHandler,
  MappingRecord,
  ScheduleInput,
  StructuredLineItemInput,
  StructuredTaxItemInput,
} from '@invoiceleaf/integration-sdk';
import { firstFinite, toBoundedInt, toDateOnly, toErrorMessage, trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { InvoiceImportResult, PapierkramIntegrationConfig, SyncFailure } from '../types.js';
import type { PapierkramClient, PapierkramInvoice, PapierkramInvoiceDetail } from '../papierkram/client.js';
import { MAX_PAGE_SIZE } from '../papierkram/client.js';
import { createPapierkramClient, SYSTEM } from '../papierkram/connection.js';
import { parseVatRate, roundCents, toMoney } from '../papierkram/amounts.js';

const ENTITY_INVOICE = 'invoice';
const ENTITY_COMPANY = 'company';
const ENTITY_PAYMENT = 'payment';
/** Papierkram supports invoices in EUR only, and its API has no currency field. */
const CURRENCY = 'EUR';
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOOKBACK_DAYS = 90;
const DEFAULT_MAX_INVOICES_PER_RUN = 25;
const MAX_REPORTED_FAILURES = 25;
/** States of invoices that were never issued or no longer count. */
const NOT_ISSUED_STATES = new Set(['draft', 'canceled', 'deleted']);

type Context = IntegrationContext<PapierkramIntegrationConfig>;

/**
 * Papierkram's API has no "changed since" filter and no change timestamp on
 * invoices, so every run lists the invoices dated within the lookback window
 * (list requests cost no API credits). New issued invoices are imported, and
 * already imported ones are checked for new payments from the list data alone.
 */
export const pullInvoicesFromPapierkram: IntegrationHandler<
  ScheduleInput,
  InvoiceImportResult,
  PapierkramIntegrationConfig
> = async (_input, context: Context): Promise<InvoiceImportResult> => {
  const startedAt = new Date().toISOString();
  const failures: SyncFailure[] = [];
  const result: Omit<InvoiceImportResult, 'success' | 'message' | 'error'> = {
    startedAt,
    completedAt: startedAt,
    processed: 0,
    imported: 0,
    deferred: 0,
    skipped: 0,
    failed: 0,
    paymentsRecorded: 0,
    failures,
  };

  try {
    const client = await createPapierkramClient(context);
    const lookbackDays = toBoundedInt(context.config.lookbackDays, DEFAULT_LOOKBACK_DAYS, 1, 730);
    const maxNewPerRun = toBoundedInt(context.config.maxInvoicesPerRun, DEFAULT_MAX_INVOICES_PER_RUN, 1, 100);
    const attachPdf = context.config.attachProviderPdf ?? true;
    const now = Date.now();
    const today = isoDate(now);

    const invoices = await listInvoicesSince(client, isoDate(now - lookbackDays * DAY_MS));
    // Oldest first, so the per-run limit defers the newest invoices.
    invoices.sort(
      (a, b) => (a.document_date ?? '').localeCompare(b.document_date ?? '') || a.id - b.id
    );

    let importAttempts = 0;
    for (const invoice of invoices) {
      result.processed += 1;
      try {
        const existing = await context.mappings.findByExternal({
          system: SYSTEM,
          entity: ENTITY_INVOICE,
          externalId: String(invoice.id),
        });
        if (existing?.localId) {
          result.skipped += 1;
          result.paymentsRecorded += await recordPaymentProgress(context, invoice, existing, today);
          continue;
        }
        if (!isIssued(invoice)) {
          result.skipped += 1;
          continue;
        }
        // Each import costs a detail request and, with the PDF, credits; the
        // limit keeps a run within Papierkram's request rate limit.
        if (importAttempts >= maxNewPerRun) {
          result.deferred += 1;
          continue;
        }
        importAttempts += 1;

        const imported = await importInvoice(context, client, invoice.id, attachPdf);
        if (!imported) {
          result.skipped += 1;
          continue;
        }
        result.imported += 1;
        try {
          result.paymentsRecorded += await recordPaymentProgress(context, imported.invoice, imported.mapping, today);
        } catch (paymentError) {
          // The next run checks the invoice again and records the payment then.
          context.logger.warn('Could not record the payment of an imported Papierkram invoice.', {
            invoiceId: invoice.id,
            error: toErrorMessage(paymentError),
          });
        }
      } catch (error) {
        result.failed += 1;
        if (failures.length < MAX_REPORTED_FAILURES) {
          failures.push({ externalId: String(invoice.id), reason: toErrorMessage(error) });
        }
        context.logger.error('Papierkram invoice sync failed', {
          invoiceId: invoice.id,
          error: toErrorMessage(error),
        });
      }
    }

    return {
      ...result,
      completedAt: new Date().toISOString(),
      success: result.failed === 0,
      message:
        result.failed === 0
          ? `Imported ${result.imported} Papierkram invoice(s) and recorded ${result.paymentsRecorded} payment(s).`
          : `Synced Papierkram invoices with ${result.failed} failure(s).`,
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('Papierkram invoice import run failed', { error: message });
    return {
      ...result,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

async function listInvoicesSince(client: PapierkramClient, documentDateFrom: string): Promise<PapierkramInvoice[]> {
  const invoices: PapierkramInvoice[] = [];
  const seen = new Set<number>();
  for (let page = 1; ; page += 1) {
    const response = await client.listInvoices({ documentDateFrom, page, pageSize: MAX_PAGE_SIZE });
    const entries = response.entries ?? [];
    for (const invoice of entries) {
      if (!seen.has(invoice.id)) {
        seen.add(invoice.id);
        invoices.push(invoice);
      }
    }
    if (!response.has_more || entries.length === 0) {
      return invoices;
    }
  }
}

function isIssued(invoice: PapierkramInvoice): boolean {
  const state = (invoice.state ?? '').toLowerCase();
  return !NOT_ISSUED_STATES.has(state) && !!trimToUndefined(invoice.invoice_no ?? undefined);
}

async function importInvoice(
  context: Context,
  client: PapierkramClient,
  invoiceId: number,
  attachPdf: boolean
): Promise<{ invoice: PapierkramInvoiceDetail; mapping: MappingRecord } | undefined> {
  const invoice = await client.getInvoice(invoiceId);
  if (!isIssued(invoice)) {
    return undefined;
  }

  const invoiceNumber = trimToUndefined(invoice.invoice_no ?? undefined)!;
  const receiverId = await resolveReceiverCompanyId(context, invoice);

  // Attach the Papierkram PDF when enabled; a download failure downgrades to
  // a document without a file, not an import failure.
  let contentBase64: string | undefined;
  if (attachPdf) {
    try {
      contentBase64 = await client.downloadInvoicePdf(invoice.id);
    } catch (pdfError) {
      context.logger.warn('Papierkram invoice PDF download failed; importing without the file.', {
        invoiceId: invoice.id,
        error: toErrorMessage(pdfError),
      });
    }
  }

  // Created fully structured from the API data; skips OCR/AI processing.
  const created = await context.data.createStructuredDocument({
    source: SYSTEM,
    externalRef: `${SYSTEM}:invoice:${invoice.id}`,
    description: trimToUndefined(invoice.name ?? undefined) ?? `Imported from Papierkram invoice ${invoiceNumber}`,
    invoiceId: invoiceNumber,
    invoiceDate: toDateOnly(invoice.document_date ?? undefined),
    dueDate: toDateOnly(invoice.due_date ?? undefined),
    currency: CURRENCY,
    accountingType: 'RECEIVABLE',
    receiverId,
    netAmount: toMoney(invoice.total_net),
    taxAmount: toMoney(invoice.total_vat),
    totalAmount: toMoney(invoice.total_gross),
    amountDue: toMoney(invoice.outstanding_amount),
    lineItems: buildLineItems(invoice),
    taxItems: buildTaxItems(invoice),
    fileName: contentBase64 ? `${invoiceNumber}.pdf` : undefined,
    contentType: contentBase64 ? 'application/pdf' : undefined,
    contentBase64,
  });

  const state = (invoice.state ?? '').toLowerCase() || null;
  const mapping: MappingRecord = {
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    localId: created.documentId,
    externalId: String(invoice.id),
    metadata: {
      direction: 'inbound',
      invoiceNumber,
      papierkramState: state,
      customerId: invoice.customer?.id != null ? String(invoice.customer.id) : null,
      duplicate: created.duplicate,
      paidAmount: '0.00',
    },
  };
  await context.mappings.upsert(mapping);

  await context.data.patchDocumentIntegrationMeta({
    documentId: created.documentId,
    system: SYSTEM,
    externalId: String(invoice.id),
    status: 'synced',
    lastSyncedAt: new Date().toISOString(),
    metadata: {
      papierkramInvoiceId: invoice.id,
      invoiceNumber,
      papierkramState: state,
      direction: 'inbound',
      duplicate: created.duplicate,
    },
  });

  return { invoice, mapping };
}

function buildLineItems(invoice: PapierkramInvoiceDetail): StructuredLineItemInput[] | undefined {
  const items: StructuredLineItemInput[] = [];
  for (const line of invoice.line_items ?? []) {
    // Group headings carry no amounts.
    if (firstFinite(line.total_net) === undefined) {
      continue;
    }
    const price = firstFinite(line.price);
    items.push({
      name: trimToUndefined(line.name ?? undefined) ?? trimToUndefined(line.description ?? undefined) ?? 'Position',
      quantity: firstFinite(line.quantity),
      // With gross pricing `price` is not the net unit price.
      unitAmount: !invoice.gross && price !== undefined ? String(price) : undefined,
      taxPercentage: parseVatRate(line.vat_rate),
      netAmount: toMoney(line.total_net),
      taxAmount: toMoney(line.total_vat),
      totalAmount: toMoney(line.total_gross),
    });
  }
  // Document-level discounts and surcharges are net amounts applied after the
  // positions; adding them keeps the line items summing to the invoice net.
  for (const charge of invoice.document_charges ?? []) {
    const amount = firstFinite(charge.discount_calculated);
    if (!amount) {
      continue;
    }
    const isDiscount = charge.type_of === 'document_discount';
    items.push({
      name: trimToUndefined(charge.name ?? undefined) ?? (isDiscount ? 'Discount' : 'Surcharge'),
      netAmount: toMoney(isDiscount ? -Math.abs(amount) : Math.abs(amount)),
    });
  }
  return items.length > 0 ? items : undefined;
}

/**
 * VAT breakdown per rate. With one rate the invoice totals are exact. With
 * several rates the positions are summed per rate, which is only exact when
 * no document discount or surcharge spreads across the rates.
 */
function buildTaxItems(invoice: PapierkramInvoiceDetail): StructuredTaxItemInput[] | undefined {
  const positions = (invoice.line_items ?? []).filter((line) => firstFinite(line.total_net) !== undefined);
  if (positions.length === 0 || positions.some((line) => parseVatRate(line.vat_rate) === undefined)) {
    return undefined;
  }

  const byRate = new Map<number, { name: string; net: number; tax: number }>();
  for (const line of positions) {
    const rate = parseVatRate(line.vat_rate)!;
    const entry = byRate.get(rate) ?? { name: trimToUndefined(line.vat_rate ?? undefined) ?? `${rate}%`, net: 0, tax: 0 };
    entry.net += firstFinite(line.total_net) ?? 0;
    entry.tax += firstFinite(line.total_vat) ?? 0;
    byRate.set(rate, entry);
  }

  if (byRate.size === 1) {
    const [rate, entry] = [...byRate.entries()][0]!;
    return [
      {
        name: entry.name,
        taxPercentage: rate,
        netAmount: toMoney(invoice.total_net),
        taxAmount: toMoney(invoice.total_vat),
      },
    ];
  }
  const hasDocumentCharges = (invoice.document_charges ?? []).some((charge) => !!firstFinite(charge.discount_calculated));
  if (hasDocumentCharges) {
    return undefined;
  }
  return [...byRate.entries()].map(([rate, entry]) => ({
    name: entry.name,
    taxPercentage: rate,
    netAmount: roundCents(entry.net).toFixed(2),
    taxAmount: roundCents(entry.tax).toFixed(2),
  }));
}

async function resolveReceiverCompanyId(context: Context, invoice: PapierkramInvoiceDetail): Promise<string | undefined> {
  const customerId = invoice.customer?.id != null ? String(invoice.customer.id) : undefined;
  const billing = invoice.billing ?? {};
  const name = trimToUndefined(billing.company ?? undefined) ?? trimToUndefined(invoice.customer?.name ?? undefined);
  const email = trimToUndefined(billing.email ?? undefined);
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
      name: name ?? email ?? `Papierkram customer ${customerId}`,
      email,
      vatId: trimToUndefined(billing.ust_idnr ?? undefined),
      street: trimToUndefined(billing.street ?? undefined),
      zip: trimToUndefined(billing.zip ?? undefined),
      city: trimToUndefined(billing.city ?? undefined),
      country: trimToUndefined(billing.country ?? undefined),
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
 * Amount paid so far: gross total minus the open amount. Undefined when it
 * cannot be derived safely: invoices that deduct down payments are left out
 * because the API does not document how `outstanding_amount` treats them.
 */
function paidAmount(invoice: PapierkramInvoice): number | undefined {
  if ((firstFinite(invoice.down_payment_total_gross) ?? 0) !== 0) {
    return undefined;
  }
  const total = firstFinite(invoice.total_gross);
  const outstanding = firstFinite(invoice.outstanding_amount);
  if (total === undefined || outstanding === undefined) {
    return undefined;
  }
  return Math.max(0, roundCents(total - outstanding));
}

/**
 * Papierkram reports no individual payments, only the open amount and the
 * date an invoice was paid in full. Each increase of the paid amount is
 * recorded as one payment allocated to the document. The payment date is the
 * paid-in-full date when there is one, otherwise the day the increase is seen.
 * Returns the number of payments recorded (0 or 1).
 */
async function recordPaymentProgress(
  context: Context,
  invoice: PapierkramInvoice,
  mapping: MappingRecord,
  today: string
): Promise<number> {
  if (NOT_ISSUED_STATES.has((invoice.state ?? '').toLowerCase())) {
    return 0;
  }
  const paid = paidAmount(invoice);
  if (paid === undefined) {
    return 0;
  }
  const recorded = firstFinite(mapping.metadata?.paidAmount as string | number | undefined) ?? 0;
  const delta = roundCents(paid - recorded);
  if (delta <= 0) {
    // A lower paid amount means a payment was removed in Papierkram; that is
    // not reversed here.
    return 0;
  }

  const paymentKey = `${invoice.id}:${Math.round(paid * 100)}`;
  const existingPayment = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_PAYMENT,
    externalId: paymentKey,
  });

  if (!existingPayment?.localId) {
    const fullyPaid = (firstFinite(invoice.outstanding_amount) ?? 0) <= 0;
    const amount = delta.toFixed(2);
    const invoiceNumber = trimToUndefined(invoice.invoice_no ?? undefined) ?? String(invoice.id);
    const created = await context.payments.create({
      paymentDate: (fullyPaid ? toDateOnly(invoice.paid_at_date ?? undefined) : undefined) ?? today,
      amount,
      currency: CURRENCY,
      direction: 'INCOMING',
      reference: `Papierkram invoice ${invoiceNumber}`,
      externalRef: `${SYSTEM}:payment:${paymentKey}`,
      allocations: [{ documentId: mapping.localId, amount }],
    });
    await context.mappings.upsert({
      system: SYSTEM,
      entity: ENTITY_PAYMENT,
      localId: created.paymentId,
      externalId: paymentKey,
      metadata: {
        papierkramInvoiceId: invoice.id,
        allocatedDocumentId: mapping.localId,
        amount,
        currency: CURRENCY,
        duplicate: created.duplicate,
        allocationError: created.allocationError ?? null,
      },
    });
  }

  await context.mappings.upsert({
    ...mapping,
    metadata: { ...mapping.metadata, paidAmount: paid.toFixed(2) },
  });
  return existingPayment?.localId ? 0 : 1;
}

function isoDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}
