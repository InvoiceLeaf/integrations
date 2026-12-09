import type { Document, IntegrationContext, IntegrationHandler, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { toBoundedInt, toFiniteNumber, firstFinite, trimToUndefined } from '@invoiceleaf/integration-sdk';
import type {
  SevdeskIntegrationConfig,
  SevdeskSyncState,
  SyncFailure,
  SyncInvoicesResult,
} from '../types.js';
import type {
  SevdeskContact,
  SevdeskContactCreateInput,
  SevdeskInvoicePositionInput,
  SevdeskInvoiceUpsertInput,
  SevdeskVoucherCreateInput,
  SevdeskVoucherPositionInput,
} from '../sevdesk/client.js';
import { SevdeskApiError, SevdeskClient } from '../sevdesk/client.js';
import { resolveSevdeskApiKey } from './auth.js';

export const SYSTEM = 'sevdesk';
export const ENTITY_INVOICE = 'invoice';
export const ENTITY_VOUCHER = 'voucher';
export const ENTITY_CONTACT = 'contact';
export const SYNC_STATE_KEY = 'sevdesk:lastSuccessfulSyncAt';
const DEFAULT_LOOKBACK_HOURS = 24;
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_DOCUMENTS_PER_RUN = 100;
const MAX_REPORTED_FAILURES = 25;
/** sevDesk contact category "Supplier" (3 is "Customer"). */
const SUPPLIER_CONTACT_CATEGORY_ID = 2;
/** sevDesk 2.0 expense tax rule "Vorsteuerabziehbare Aufwendungen" (0, 7 and 19 %). */
const DEFAULT_EXPENSE_TAX_RULE_ID = '9';

/** What a document became in sevDesk: a sales invoice, or an expense voucher for a supplier invoice. */
export interface SyncedSevdeskRecord {
  entity: typeof ENTITY_INVOICE | typeof ENTITY_VOUCHER;
  id: string;
  number?: string;
  status?: string | number;
}

export function toSyncMetadata(record: SyncedSevdeskRecord): Record<string, unknown> {
  if (record.entity === ENTITY_VOUCHER) {
    return {
      sevdeskVoucherId: record.id,
      voucherNumber: record.number,
      sevdeskStatus: record.status,
    };
  }
  return {
    sevdeskInvoiceId: record.id,
    invoiceNumber: record.number,
    sevdeskStatus: record.status,
  };
}

interface VoucherDefaults {
  status: SevdeskVoucherCreateInput['status'];
  tax: SevdeskVoucherCreateInput['tax'];
  account: SevdeskVoucherCreateInput['account'];
}

export interface RuntimeDefaults {
  contactPersonId?: number;
  addressCountryId?: number;
  unityId: number;
  taxType: NonNullable<SevdeskIntegrationConfig['taxType']>;
  taxRuleId: NonNullable<SevdeskIntegrationConfig['taxRuleId']>;
  taxText: string;
  targetStatus: NonNullable<SevdeskIntegrationConfig['targetStatus']>;
  sendTypeForOpenStatus: NonNullable<SevdeskIntegrationConfig['sendTypeForOpenStatus']>;
  invoiceType: NonNullable<SevdeskIntegrationConfig['invoiceType']>;
  defaultCurrency: string;
  defaultTaxRate: number;
  contactCategoryId: number;
  /** Resolved on the first supplier invoice of a run, so a missing booking account only fails those. */
  voucherDefaults?: Promise<VoucherDefaults>;
}

export const syncInvoices: IntegrationHandler<
  ScheduleInput,
  SyncInvoicesResult,
  SevdeskIntegrationConfig
> = async (
  _input,
  context: IntegrationContext<SevdeskIntegrationConfig>
): Promise<SyncInvoicesResult> => {
  const startedAt = new Date().toISOString();
  const failures: SyncFailure[] = [];

  const lookbackHours = toBoundedInt(
    context.config.initialSyncLookbackHours,
    DEFAULT_LOOKBACK_HOURS,
    1,
    24 * 30
  );
  const pageSize = toBoundedInt(context.config.pageSize, DEFAULT_PAGE_SIZE, 1, 200);
  const maxDocumentsPerRun = toBoundedInt(
    context.config.maxDocumentsPerRun,
    DEFAULT_MAX_DOCUMENTS_PER_RUN,
    1,
    1000
  );

  const fallbackFromDate = new Date(Date.now() - lookbackHours * 60 * 60 * 1000).toISOString();

  const resultBase: Omit<SyncInvoicesResult, 'success' | 'message' | 'error' | 'checkpointUpdated'> = {
    startedAt,
    completedAt: startedAt,
    fromDate: fallbackFromDate,
    processed: 0,
    synced: 0,
    skipped: 0,
    failed: 0,
    failures,
  };

  try {
    let fromDate = fallbackFromDate;
    try {
      const syncState = await context.state.get<SevdeskSyncState>(SYNC_STATE_KEY);
      const checkpointValue = syncState?.lastSuccessfulSyncAt;
      if (checkpointValue && Number.isFinite(Date.parse(checkpointValue))) {
        fromDate = checkpointValue;
      } else if (checkpointValue) {
        context.logger.warn('Corrupted sync checkpoint value — falling back to lookback window.', {
          key: SYNC_STATE_KEY,
          corruptedValue: checkpointValue,
        });
      }
    } catch (stateError) {
      context.logger.warn('Could not read sevDesk sync checkpoint. Using fallback lookback window.', {
        key: SYNC_STATE_KEY,
        error: toErrorMessage(stateError),
      });
    }
    resultBase.fromDate = fromDate;

    const apiKey = await resolveSevdeskApiKey(context);
    const sevdeskClient = new SevdeskClient(apiKey, context.config.baseUrl);
    const runtimeDefaults = await resolveRuntimeDefaults(context, sevdeskClient);
    if (!runtimeDefaults.contactPersonId || !runtimeDefaults.addressCountryId) {
      context.logger.warn(
        'sevDesk contactPersonId/addressCountryId could not be auto-discovered. Proceeding with minimal payload and relying on sevDesk defaults.'
      );
    }
    const contactCache = new Map<string, SevdeskContact>();

    let page = 1;
    let hasMore = true;

    while (hasMore && resultBase.processed < maxDocumentsPerRun) {
      const parsedStartDate = Date.parse(fromDate);
      const pageResult = await context.data.listDocuments({
        startDate: Number.isFinite(parsedStartDate) ? parsedStartDate : Date.parse(fallbackFromDate),
        page,
        limit: Math.min(pageSize, maxDocumentsPerRun - resultBase.processed),
      });

      if (pageResult.items.length === 0) {
        hasMore = false;
        continue;
      }

      for (const document of pageResult.items) {
        if (resultBase.processed >= maxDocumentsPerRun) {
          break;
        }

        resultBase.processed += 1;

        if (!isSyncableDocument(document, context.config.includeDraftDocuments ?? false, context.config.requireProcessedDocuments ?? false)) {
          resultBase.skipped += 1;
          continue;
        }

        try {
          const synced = await syncSingleDocument(
            context,
            sevdeskClient,
            document,
            runtimeDefaults,
            contactCache
          );
          resultBase.synced += 1;

          await context.data.patchDocumentIntegrationMeta({
            documentId: document.id,
            system: SYSTEM,
            externalId: synced.id,
            status: 'synced',
            lastSyncedAt: new Date().toISOString(),
            metadata: toSyncMetadata(synced),
          });
        } catch (error) {
          resultBase.failed += 1;
          const message = toErrorMessage(error);
          context.logger.error('Failed to sync document to sevDesk', {
            documentId: document.id,
            error: message,
          });

          if (failures.length < MAX_REPORTED_FAILURES) {
            failures.push({
              documentId: document.id,
              error: message,
            });
          }

          try {
            await context.data.patchDocumentIntegrationMeta({
              documentId: document.id,
              system: SYSTEM,
              status: 'failed',
              lastSyncedAt: new Date().toISOString(),
              errorSummary: message.slice(0, 500),
            });
          } catch (metaError) {
            context.logger.warn('Failed to patch document sync metadata after sevDesk sync error', {
              documentId: document.id,
              error: toErrorMessage(metaError),
            });
          }
        }
      }

      hasMore = pageResult.hasMore;
      page += 1;
    }

    const completedAt = new Date().toISOString();
    let checkpointUpdated = false;
    if (resultBase.failed === 0) {
      try {
        await context.state.set<SevdeskSyncState>(SYNC_STATE_KEY, {
          lastSuccessfulSyncAt: completedAt,
        });
        checkpointUpdated = true;
      } catch (stateError) {
        context.logger.warn('Could not persist sevDesk sync checkpoint.', {
          key: SYNC_STATE_KEY,
          error: toErrorMessage(stateError),
        });
      }
    }

    return {
      ...resultBase,
      completedAt,
      success: resultBase.failed === 0,
      message:
        resultBase.failed === 0
          ? `Synced ${resultBase.synced} document(s) to sevDesk.`
          : `Synced ${resultBase.synced} document(s) with ${resultBase.failed} failure(s).`,
      checkpointUpdated,
    };
  } catch (error) {
    const completedAt = new Date().toISOString();
    const message = toErrorMessage(error);
    context.logger.error('sevDesk scheduled sync failed', { error: message });

    return {
      ...resultBase,
      completedAt,
      success: false,
      error: message,
      checkpointUpdated: false,
    };
  }
};

export async function syncSingleDocument(
  context: IntegrationContext<SevdeskIntegrationConfig>,
  client: SevdeskClient,
  document: Document,
  runtimeDefaults: RuntimeDefaults,
  contactCache: Map<string, SevdeskContact>
): Promise<SyncedSevdeskRecord> {
  if (document.accountingType === 'PAYABLE') {
    return syncSupplierInvoice(context, client, document, runtimeDefaults, contactCache);
  }

  const contact = await resolveContact(context, client, document, runtimeDefaults, contactCache);

  if (!contact.id) {
    throw new Error(`Failed to resolve sevDesk contact for document ${document.id} — contact has no id`);
  }

  const existingMapping = await context.mappings.get({
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    localId: document.id,
  });

  let existingInvoiceId = existingMapping?.externalId;
  const invoiceNumber = buildInvoiceNumber(document, trimToUndefined(context.config.invoiceNumberPrefix));
  if (!existingInvoiceId && invoiceNumber) {
    const existingByNumber = await client.findInvoiceByNumber(invoiceNumber);
    if (existingByNumber?.id) {
      existingInvoiceId = existingByNumber.id;
    }
  }

  const payload = buildInvoicePayload({
    document,
    contactId: contact.id,
    invoiceId: existingInvoiceId,
    invoiceNumber,
    runtimeDefaults,
  });

  const savedInvoice = await client.saveInvoice(payload);
  let syncedInvoice = savedInvoice;
  if (runtimeDefaults.targetStatus >= 200 && savedInvoice.id) {
    syncedInvoice = await client.sendInvoiceBy(savedInvoice.id, runtimeDefaults.sendTypeForOpenStatus);
  }

  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_INVOICE,
    localId: document.id,
    externalId: syncedInvoice.id,
    metadata: {
      invoiceNumber: syncedInvoice.invoiceNumber ?? invoiceNumber ?? null,
      status: syncedInvoice.status ?? null,
    },
  });

  return {
    entity: ENTITY_INVOICE,
    id: syncedInvoice.id,
    number: syncedInvoice.invoiceNumber,
    status: syncedInvoice.status,
  };
}

/**
 * A supplier invoice becomes an expense voucher (Beleg), created once. sevDesk
 * only lets drafts change, and from then on the voucher is the bookkeeper's
 * record, so a document that already has one is left as it is.
 */
async function syncSupplierInvoice(
  context: IntegrationContext<SevdeskIntegrationConfig>,
  client: SevdeskClient,
  document: Document,
  runtimeDefaults: RuntimeDefaults,
  contactCache: Map<string, SevdeskContact>
): Promise<SyncedSevdeskRecord> {
  const existing = await context.mappings.get({
    system: SYSTEM,
    entity: ENTITY_VOUCHER,
    localId: document.id,
  });
  if (existing?.externalId) {
    const status = existing.metadata?.status;
    return {
      entity: ENTITY_VOUCHER,
      id: existing.externalId,
      number: typeof existing.metadata?.voucherNumber === 'string' ? existing.metadata.voucherNumber : undefined,
      status: typeof status === 'string' || typeof status === 'number' ? status : undefined,
    };
  }

  runtimeDefaults.voucherDefaults ??= resolveVoucherDefaults(context, client);
  const voucherDefaults = await runtimeDefaults.voucherDefaults;

  const voucherDate = toSevDate(document.invoiceDate) ?? toSevDateFromTimestamp(document.created);
  if (!voucherDate) {
    throw new Error(`Document ${document.id} is missing invoice date information.`);
  }
  const positions = buildVoucherPositions(document, runtimeDefaults);

  const contact = await resolveContact(context, client, document, runtimeDefaults, contactCache);
  if (!contact.id) {
    throw new Error(`Failed to resolve sevDesk contact for document ${document.id}: contact has no id`);
  }

  const currency = trimToUndefined(document.currency?.code) ?? runtimeDefaults.defaultCurrency;
  const voucherNumber = trimToUndefined(document.invoiceId) ?? `InvoiceLeaf ${document.id}`;
  // Reuse a voucher that an earlier run created but could not record, so a retry
  // does not book the expense twice.
  const voucher = (await client.findExpenseVoucher(voucherNumber, contact.id)) ?? await client.createExpenseVoucher({
    voucherDate,
    deliveryDate: toSevDate(document.deliveryDate) ?? voucherDate,
    paymentDeadline: toSevDate(document.dueDate),
    contactId: contact.id,
    supplierName: trimToUndefined(document.supplier?.name),
    description: voucherNumber,
    status: voucherDefaults.status,
    currency,
    foreignCurrencyDeadline:
      currency.toUpperCase() !== runtimeDefaults.defaultCurrency.toUpperCase() ? voucherDate : undefined,
    tax: voucherDefaults.tax,
    account: voucherDefaults.account,
    positions,
  });

  const status = voucher.status ?? voucherDefaults.status;
  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_VOUCHER,
    localId: document.id,
    externalId: voucher.id,
    metadata: {
      voucherNumber,
      status,
    },
  });

  return { entity: ENTITY_VOUCHER, id: voucher.id, number: voucherNumber, status };
}

async function resolveVoucherDefaults(
  context: IntegrationContext<SevdeskIntegrationConfig>,
  client: SevdeskClient
): Promise<VoucherDefaults> {
  const status = context.config.voucherStatus === 100 ? 100 : 50;

  if ((await client.getBookkeepingSystemVersion()) === '1.0') {
    const accountingTypeId = toOptionalInt(context.config.expenseAccountingTypeId);
    if (!accountingTypeId) {
      throw new Error(
        'Supplier invoices go to sevDesk as vouchers, which need a booking account. Your sevDesk account uses bookkeeping 1.0: set "Expense Accounting Type ID (sevDesk 1.0)" in the sevDesk integration settings.'
      );
    }
    return {
      status,
      tax: { taxType: context.config.taxType ?? 'default' },
      account: { accountingTypeId },
    };
  }

  const accountNumber = trimToUndefined(context.config.expenseAccountNumber);
  if (!accountNumber) {
    throw new Error(
      'Supplier invoices go to sevDesk as vouchers, which need a booking account. Set "Expense Account Number" in the sevDesk integration settings, for example 4930 (SKR03) or 6815 (SKR04) for office supplies.'
    );
  }

  const taxRuleId = context.config.expenseTaxRuleId ?? DEFAULT_EXPENSE_TAX_RULE_ID;
  const guidance = await client.getAccountGuidance(accountNumber);
  if (!guidance?.accountDatevId) {
    throw new Error(`sevDesk has no booking account ${accountNumber}.`);
  }
  const accountLabel = guidance.accountName ? `${accountNumber} (${guidance.accountName})` : accountNumber;
  if (guidance.allowedReceiptTypes && !guidance.allowedReceiptTypes.includes('EXPENSE')) {
    throw new Error(`sevDesk booking account ${accountLabel} cannot be used for expenses.`);
  }
  if (guidance.allowedTaxRules && !guidance.allowedTaxRules.some((rule) => String(rule.id) === taxRuleId)) {
    throw new Error(`sevDesk booking account ${accountLabel} does not allow expense tax rule ${taxRuleId}.`);
  }

  return {
    status,
    tax: { taxRuleId },
    account: { accountDatevId: guidance.accountDatevId },
  };
}

/**
 * One position per VAT rate when the document has a tax breakdown, otherwise
 * one position for the whole amount. The booking account is the same for all.
 */
function buildVoucherPositions(document: Document, runtimeDefaults: RuntimeDefaults): SevdeskVoucherPositionInput[] {
  const comment = defaultLineDescription(document);

  const perTaxRate: SevdeskVoucherPositionInput[] = [];
  for (const item of document.taxItems ?? []) {
    const sum = toAmount(item.netAmount);
    const taxRate = toAmount(item.taxPercentage);
    if (sum !== undefined && sum !== 0 && taxRate !== undefined) {
      perTaxRate.push({ net: true, sum, taxRate, comment });
    }
  }
  if (perTaxRate.length > 0) {
    return perTaxRate;
  }

  const net = toAmount(document.netAmount);
  const tax = toAmount(document.taxAmount);
  if (net !== undefined && net !== 0) {
    const taxRate = roundTaxRate(toTaxRateFromAmounts(tax, net)) ?? runtimeDefaults.defaultTaxRate;
    return [{ net: true, sum: net, taxRate, comment }];
  }

  const gross = toAmount(document.totalAmount);
  if (gross !== undefined && gross !== 0) {
    const taxRate =
      roundTaxRate(tax !== undefined ? toTaxRateFromAmounts(tax, gross - tax) : undefined) ??
      runtimeDefaults.defaultTaxRate;
    return [{ net: false, sum: gross, taxRate, comment }];
  }

  throw new Error(
    `Document ${document.id} has no net or total amount, so no sevDesk voucher can be created.`
  );
}

/** A rate computed from rounded amounts (18.98) is snapped to the whole percent sevDesk accepts (19). */
function roundTaxRate(rate: number | undefined): number | undefined {
  return rate === undefined ? undefined : Math.round(rate);
}

export async function resolveRuntimeDefaults(
  context: IntegrationContext<SevdeskIntegrationConfig>,
  client: SevdeskClient
): Promise<RuntimeDefaults> {
  const discovered = (await client.listInvoices({ limit: 1, offset: 0 }))?.[0];

  const contactPersonId =
    toOptionalInt(context.config.contactPersonId) ?? toOptionalInt(discovered?.contactPerson?.id);
  const addressCountryId =
    toOptionalInt(context.config.addressCountryId) ?? toOptionalInt(discovered?.addressCountry?.id);

  const sampleContact = (await client.listContacts({ limit: 1, offset: 0 }))?.[0];
  const contactCategoryId =
    toOptionalInt(context.config.contactCategoryId) ??
    toOptionalInt(sampleContact?.category?.id) ??
    3;

  return {
    contactPersonId,
    addressCountryId,
    unityId: toOptionalInt(context.config.unityId) ?? 1,
    taxType: context.config.taxType ?? 'default',
    taxRuleId: context.config.taxRuleId ?? '1',
    taxText: trimToUndefined(context.config.taxText) ?? 'Umsatzsteuer 19%',
    targetStatus: context.config.targetStatus ?? 100,
    sendTypeForOpenStatus: context.config.sendTypeForOpenStatus ?? 'VPDF',
    invoiceType: context.config.invoiceType ?? 'RE',
    defaultCurrency:
      trimToUndefined(context.config.defaultCurrency) ??
      trimToUndefined(discovered?.currency) ??
      'EUR',
    defaultTaxRate: toBoundedNumber(context.config.defaultTaxRate, 19, 0, 100),
    contactCategoryId,
  };
}

async function resolveContact(
  context: IntegrationContext<SevdeskIntegrationConfig>,
  client: SevdeskClient,
  document: Document,
  runtimeDefaults: RuntimeDefaults,
  contactCache: Map<string, SevdeskContact>
): Promise<SevdeskContact> {
  const company = pickCompanyForDocument(document);
  const companyId = trimToUndefined(company?.id);
  const contactName =
    trimToUndefined(company?.name) ||
    trimToUndefined(context.config.fallbackContactName) ||
    'InvoiceLeaf Contact';
  const cacheKey = companyId ?? buildCompanyCacheKey(company) ?? `fallback-name:${normalizeContactName(contactName)}`;
  const cached = contactCache.get(cacheKey);
  if (cached?.id) {
    return cached;
  }

  if (companyId) {
    const mapping = await context.mappings.get({
      system: SYSTEM,
      entity: ENTITY_CONTACT,
      localId: companyId,
    });
    if (mapping?.externalId) {
      const mapped = { id: mapping.externalId, objectName: 'Contact' };
      contactCache.set(cacheKey, mapped);
      return mapped;
    }
  }

  const customerNumber = companyId ? buildCustomerNumber(companyId) : undefined;
  if (customerNumber) {
    const existing = await client.listContacts({ customerNumber, limit: 1, offset: 0 });
    if (existing[0]?.id) {
      if (companyId) {
        await context.mappings.upsert({
          system: SYSTEM,
          entity: ENTITY_CONTACT,
          localId: companyId,
          externalId: existing[0].id,
          metadata: {
            contactName: existing[0].name ?? null,
            customerNumber,
          },
        });
      }
      contactCache.set(cacheKey, existing[0]);
      return existing[0];
    }
  }

  const createInput: SevdeskContactCreateInput = {
    name: contactName,
    categoryId:
      document.accountingType === 'PAYABLE' ? SUPPLIER_CONTACT_CATEGORY_ID : runtimeDefaults.contactCategoryId,
    customerNumber,
    taxNumber: trimToUndefined(company?.taxNumber),
    vatNumber: trimToUndefined(company?.vatId),
  };

  const created = await client.createContact(createInput);

  if (companyId && created.id) {
    await context.mappings.upsert({
      system: SYSTEM,
      entity: ENTITY_CONTACT,
      localId: companyId,
      externalId: created.id,
      metadata: {
        contactName: created.name ?? contactName,
        customerNumber: createInput.customerNumber ?? null,
      },
    });
  }

  contactCache.set(cacheKey, created);
  return created;
}

function buildCompanyCacheKey(company: Document['supplier'] | Document['receiver'] | undefined): string | undefined {
  const name = trimToUndefined(company?.name);
  if (!name) {
    return undefined;
  }
  const normalized = normalizeContactName(name);
  const taxId = trimToUndefined(company?.taxNumber);
  const vatId = trimToUndefined(company?.vatId);
  // Include address fields to differentiate same-name companies without tax IDs
  const city = trimToUndefined(company?.city);
  const zip = trimToUndefined(company?.zip);
  if (taxId || vatId) {
    return `company:${normalized}|${taxId ?? ''}|${vatId ?? ''}`;
  }
  if (city || zip) {
    return `company-addr:${normalized}|${city ?? ''}|${zip ?? ''}`;
  }
  return `company-name:${normalized}`;
}

function normalizeContactName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

function pickCompanyForDocument(document: Document): Document['supplier'] | Document['receiver'] {
  if (document.accountingType === 'PAYABLE') {
    return document.supplier ?? document.receiver;
  }
  return document.receiver ?? document.supplier;
}

interface BuildInvoicePayloadInput {
  document: Document;
  contactId: string;
  invoiceId?: string;
  invoiceNumber?: string;
  runtimeDefaults: RuntimeDefaults;
}

function buildInvoicePayload(input: BuildInvoicePayloadInput): SevdeskInvoiceUpsertInput {
  const lineItems = buildLineItems(input.document, input.runtimeDefaults);
  const invoiceDate = toSevDate(input.document.invoiceDate) ?? toSevDateFromTimestamp(input.document.created);
  if (!invoiceDate) {
    throw new Error(`Document ${input.document.id} is missing invoice date information.`);
  }

  const company = pickCompanyForDocument(input.document);
  const payload: SevdeskInvoiceUpsertInput = {
    id: input.invoiceId,
    invoiceDate,
    contactId: input.contactId,
    contactPersonId: input.runtimeDefaults.contactPersonId,
    addressCountryId: input.runtimeDefaults.addressCountryId,
    invoiceType: input.runtimeDefaults.invoiceType,
    currency: trimToUndefined(input.document.currency?.code) ?? input.runtimeDefaults.defaultCurrency,
    taxType: input.runtimeDefaults.taxType,
    taxRuleId: input.runtimeDefaults.taxRuleId,
    taxText: input.runtimeDefaults.taxText,
    taxRate: toTaxRateFromAmounts(input.document.taxAmount, input.document.netAmount) ?? input.runtimeDefaults.defaultTaxRate,
    discount: input.document.discount ?? 0,
    status: input.runtimeDefaults.targetStatus,
    invoiceNumber: input.invoiceNumber,
    header: input.invoiceNumber ? `Invoice ${input.invoiceNumber}` : undefined,
    address: formatAddress(company),
    positions: lineItems,
  };

  return payload;
}

function buildLineItems(document: Document, runtimeDefaults: RuntimeDefaults): SevdeskInvoicePositionInput[] {
  const lineItems: SevdeskInvoicePositionInput[] = [];

  for (const [index, item] of (document.lineItems ?? []).entries()) {
    const quantity = toFiniteNumber(item.quantity, 1);
    const safeQuantity = Math.max(quantity === 0 ? 1 : Math.abs(quantity), 1);
    const computedLineAmount = firstFinite(toAmount(item.netAmount), toAmount(item.totalAmount), 0) ?? 0;
    const unitAmount = toAmount(item.unitAmount) ?? computedLineAmount / safeQuantity;
    const taxRate =
      toTaxRateFromAmounts(item.taxAmount, item.netAmount) ??
      toFiniteNumber(document.taxItems?.[0]?.taxPercentage, runtimeDefaults.defaultTaxRate);

    lineItems.push({
      name: trimToUndefined(item.name) || defaultLineDescription(document),
      quantity: safeQuantity,
      price: Math.abs(unitAmount),
      taxRate,
      unityId: runtimeDefaults.unityId,
      text: trimToUndefined(item.name),
      positionNumber: index,
    });
  }

  const filtered = lineItems.filter(
    (item) => Number.isFinite(item.price) && item.price! >= 0 && Number.isFinite(item.quantity)
  );

  if (filtered.length > 0) {
    for (let i = 0; i < filtered.length; i++) {
      filtered[i].positionNumber = i;
    }
    return filtered;
  }

  const rawAmount = firstFinite(
    toAmount(document.netAmount),
    toAmount(document.totalAmount),
    toAmount(document.amountDue)
  );
  const amount = rawAmount !== undefined ? Math.abs(rawAmount) : undefined;
  if (amount === undefined || amount === 0) {
    throw new Error(
      `Document ${document.id} has no line items and no valid amount (netAmount, totalAmount, amountDue are all missing or zero). Cannot create a sevDesk invoice with price 0.`
    );
  }
  return [
    {
      name: defaultLineDescription(document),
      quantity: 1,
      price: amount,
      taxRate: runtimeDefaults.defaultTaxRate,
      unityId: runtimeDefaults.unityId,
      positionNumber: 0,
    },
  ];
}

function buildCustomerNumber(companyId: string): string {
  const normalized = companyId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20);
  return `IL-${normalized || 'CONTACT'}`;
}

function buildInvoiceNumber(document: Document, prefix?: string): string | undefined {
  const invoiceId = trimToUndefined(document.invoiceId);
  if (!invoiceId) {
    return undefined;
  }

  const value = `${prefix ?? ''}${invoiceId}`.trim();
  return value.length > 0 ? value.slice(0, 80) : undefined;
}

function formatAddress(company: Document['supplier'] | Document['receiver'] | undefined): string | undefined {
  if (!company) {
    return undefined;
  }

  const lines = [
    trimToUndefined(company.name),
    trimToUndefined(company.street),
    formatCityLine(company.zip, company.city),
    trimToUndefined(company.country),
  ].filter((line): line is string => Boolean(line));

  return lines.length > 0 ? lines.join('\n') : undefined;
}

function formatCityLine(postalCode?: string, city?: string): string | undefined {
  const value = [trimToUndefined(postalCode), trimToUndefined(city)].filter(
    (part): part is string => Boolean(part)
  );
  return value.length > 0 ? value.join(' ') : undefined;
}

function defaultLineDescription(document: Document): string {
  return trimToUndefined(document.description) || `Invoice ${document.invoiceId ?? document.id}`;
}

export function isSyncableDocument(document: Document, includeDraftDocuments: boolean, requireProcessedDocuments: boolean = true): boolean {
  if (!document.id || document.deleted || trimToUndefined(document.duplicateOfId)) {
    return false;
  }

  if (document.documentStatus === 'CANCELLED') {
    return false;
  }

  if (document.documentStatus === 'DRAFT' && !includeDraftDocuments) {
    return false;
  }

  if (requireProcessedDocuments && document.processed === false) {
    return false;
  }

  // A supplier invoice voucher is created once and not changed afterwards, so wait for the extracted figures.
  if (document.accountingType === 'PAYABLE' && document.processed === false) {
    return false;
  }

  return true;
}

function toBoundedNumber(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  const parsed = value as number;
  if (parsed < min) {
    return min;
  }
  if (parsed > max) {
    return max;
  }
  return parsed;
}

function toSevDate(isoDate: string | undefined): string | undefined {
  if (!isoDate) {
    return undefined;
  }
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return `${String(date.getUTCDate()).padStart(2, '0')}.${String(date.getUTCMonth() + 1).padStart(2, '0')}.${date.getUTCFullYear()}`;
}

function toSevDateFromTimestamp(value: number | undefined): string | undefined {
  if (!Number.isFinite(value)) {
    return undefined;
  }
  const date = new Date(value as number);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return `${String(date.getUTCDate()).padStart(2, '0')}.${String(date.getUTCMonth() + 1).padStart(2, '0')}.${date.getUTCFullYear()}`;
}

/**
 * The plugin runtime delivers document money fields (netAmount, taxAmount,
 * totalAmount, unitAmount, amountDue, ...) as decimal strings to keep their
 * precision, although the SDK types them as numbers.
 */
function toAmount(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const amount = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(amount) ? amount : undefined;
}

function toTaxRateFromAmounts(taxValue: unknown, netValue: unknown): number | undefined {
  const taxAmount = toAmount(taxValue);
  const netAmount = toAmount(netValue);
  if (taxAmount === undefined || netAmount === undefined || netAmount === 0) {
    return undefined;
  }
  const rate = (taxAmount / netAmount) * 100;
  if (!Number.isFinite(rate)) {
    return undefined;
  }
  return Math.max(0, Math.min(100, Number(rate.toFixed(2))));
}

function toOptionalInt(value: number | string | undefined): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof SevdeskApiError) {
    const body = error.responseBody ? ` ${error.responseBody}` : '';
    return `sevDesk API ${error.status}:${body}`.trim();
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
