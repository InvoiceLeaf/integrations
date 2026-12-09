import { requestResponseWithRetry, requestWithRetry } from '@invoiceleaf/integration-sdk';

const PAGE_SIZE = 100;
/**
 * Consecutive pages overlap by this many entries (deduplicated by id), so an
 * entry modified during the run, which moves to the end of the
 * lastModifiedDate order, cannot shift an unread entry past a page boundary.
 */
const PAGE_OVERLAP = 5;
/** Invoice ids per `salesInvoiceId-in` filter, to keep URLs short. */
const IDS_PER_FILTER = 50;

/** Sales invoice statuses of issued invoices (a document exists). */
export const ISSUED_STATUSES = ['DOCUMENT_CREATED', 'OPEN_ITEM_CREATED'];

export interface WeclappList<T> {
  result?: T[];
  referencedEntities?: Record<string, unknown[]>;
}

export interface WeclappRecordAddress {
  company?: string;
  company2?: string;
  firstName?: string;
  lastName?: string;
  street1?: string;
  street2?: string;
  zipcode?: string;
  city?: string;
  /** ISO 3166-1 alpha-2. */
  countryCode?: string;
}

/** Decimal fields are JSON strings in the weclapp API, e.g. "119.00". */
export interface WeclappSalesInvoiceItem {
  id: string;
  positionNumber?: number;
  title?: string;
  quantity?: string;
  unitPrice?: string;
  netAmount?: string;
  grossAmount?: string;
  taxId?: string;
}

export interface WeclappShippingCostItem {
  id: string;
  unitPrice?: string;
  netAmount?: string;
  grossAmount?: string;
  taxId?: string;
}

export interface WeclappSalesInvoice {
  id: string;
  /** Epoch milliseconds. */
  lastModifiedDate: number;
  invoiceNumber?: string;
  /** Epoch milliseconds. */
  invoiceDate?: number;
  /** Epoch milliseconds. */
  dueDate?: number;
  /** CANCELLED | DOCUMENT_CREATED | ENTRY_COMPLETED | NEW | OPEN_ITEM_CREATED */
  status?: string;
  /** STANDARD_INVOICE, CREDIT_NOTE, ... */
  salesInvoiceType?: string;
  customerId?: string;
  recordCurrencyId?: string;
  /** NET1..NET300 or GROSS1..GROSS300; with a GROSS channel `unitPrice` is gross. */
  salesChannel?: string;
  netAmount?: string;
  vatAmount?: string;
  grossAmount?: string;
  headerDiscount?: string;
  headerSurcharge?: string;
  recordAddress?: WeclappRecordAddress;
  salesInvoiceItems?: WeclappSalesInvoiceItem[];
  shippingCostItems?: WeclappShippingCostItem[];
}

export interface WeclappParty {
  id: string;
  partyType?: string;
  company?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
}

export interface WeclappCurrency {
  id: string;
  name?: string;
}

export interface WeclappTax {
  id: string;
  name?: string;
  /** Percentage, e.g. "19". */
  taxValue?: string;
}

export interface WeclappPaymentApplication {
  id: string;
  /** Epoch milliseconds. */
  createdDate?: number;
  amountApplied?: string;
  amountDiscountApplied?: string;
  bankTransactionId?: string;
  cashTransactionId?: string;
}

export interface WeclappSalesOpenItem {
  id: string;
  /** Epoch milliseconds. */
  lastModifiedDate: number;
  openItemNumber?: string;
  amount?: string;
  amountOpen?: string;
  amountPaid?: string;
  cleared?: boolean;
  salesInvoiceId?: string;
  paymentApplications?: WeclappPaymentApplication[];
}

export class WeclappApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = 'WeclappApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

/** weclapp errors follow RFC 7807: `title` and, when available, `detail`. */
function createError(_message: string, status: number, responseBody: string): WeclappApiError {
  let detail = '';
  try {
    const parsed = JSON.parse(responseBody) as { title?: unknown; detail?: unknown };
    const parts = [parsed.title, parsed.detail].filter((part): part is string => typeof part === 'string' && part !== '');
    if (parts.length > 0) {
      detail = `: ${parts.join(' - ')}`;
    }
  } catch {
    // Not JSON (weclapp may answer errors with text/plain); the status is enough.
  }
  let hint = '';
  if (status === 401) {
    hint = ' Check the API token and the tenant name.';
  } else if (status === 403) {
    hint = ' The weclapp user of this API token lacks the permission for this data.';
  }
  return new WeclappApiError(`weclapp API request failed with status ${status}${detail}.${hint}`, status, responseBody);
}

function pastLimit(items: Array<{ lastModifiedDate?: number }>, limit: number): boolean {
  return items.length > limit && items[items.length - 1]!.lastModifiedDate !== items[limit - 1]!.lastModifiedDate;
}

export class WeclappClient {
  private readonly baseUrl: string;
  private readonly apiToken: string;

  constructor(tenant: string, apiToken: string) {
    this.baseUrl = `https://${tenant}.weclapp.com/webapp/api/v2`;
    this.apiToken = apiToken;
  }

  private headers(accept: string): Record<string, string> {
    return {
      AuthenticationToken: this.apiToken,
      Accept: accept,
      'User-Agent': 'InvoiceLeaf-weclapp-integration',
    };
  }

  private async get<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === '') continue;
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    const query = parts.length > 0 ? `?${parts.join('&')}` : '';
    return requestWithRetry<T>(
      `${this.baseUrl}${path}${query}`,
      { method: 'GET', headers: this.headers('application/json') },
      { method: 'GET', createError }
    );
  }

  /**
   * Read a query endpoint page by page (offset based, overlapping pages)
   * until a short page, or until the entries go past `limit` and past every
   * entry that shares the lastModifiedDate of the limit-th one.
   */
  private async collect<T extends { id: string; lastModifiedDate?: number }>(
    path: string,
    params: Record<string, string | number | undefined>,
    limit: number
  ): Promise<{ items: T[]; referencedEntities: Record<string, unknown[]> }> {
    const items: T[] = [];
    const seen = new Set<string>();
    const referencedEntities: Record<string, unknown[]> = {};
    for (let offset = 0; ; offset += PAGE_SIZE - PAGE_OVERLAP) {
      const page = await this.get<WeclappList<T>>(path, { ...params, offset, pageSize: PAGE_SIZE });
      const result = page.result ?? [];
      for (const item of result) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          items.push(item);
        }
      }
      for (const [entity, entries] of Object.entries(page.referencedEntities ?? {})) {
        (referencedEntities[entity] ??= []).push(...entries);
      }
      if (result.length < PAGE_SIZE || pastLimit(items, limit)) {
        return { items, referencedEntities };
      }
    }
  }

  /**
   * Issued sales invoices (credit notes excluded) modified after the given
   * time, oldest change first, with their customers.
   */
  async listIssuedSalesInvoicesModifiedSince(
    modifiedAfter: number,
    limit: number
  ): Promise<{ invoices: WeclappSalesInvoice[]; parties: Map<string, WeclappParty> }> {
    const { items, referencedEntities } = await this.collect<WeclappSalesInvoice>(
      '/salesInvoice',
      {
        'lastModifiedDate-gt': modifiedAfter,
        'status-in': JSON.stringify(ISSUED_STATUSES),
        'salesInvoiceType-ne': 'CREDIT_NOTE',
        sort: 'lastModifiedDate',
        includeReferencedEntities: 'customerId',
      },
      limit
    );
    const parties = new Map<string, WeclappParty>();
    for (const party of (referencedEntities.party ?? []) as WeclappParty[]) {
      parties.set(party.id, party);
    }
    return { invoices: items, parties };
  }

  /** Sales open items (receivables with their payment applications) modified after the given time. */
  async listSalesOpenItemsModifiedSince(modifiedAfter: number, limit: number): Promise<WeclappSalesOpenItem[]> {
    const { items } = await this.collect<WeclappSalesOpenItem>(
      '/salesOpenItem',
      { 'lastModifiedDate-gt': modifiedAfter, sort: 'lastModifiedDate' },
      limit
    );
    return items;
  }

  /** Sales open items of the given invoices. */
  async listSalesOpenItemsForInvoices(salesInvoiceIds: string[]): Promise<WeclappSalesOpenItem[]> {
    const openItems: WeclappSalesOpenItem[] = [];
    for (let i = 0; i < salesInvoiceIds.length; i += IDS_PER_FILTER) {
      const ids = salesInvoiceIds.slice(i, i + IDS_PER_FILTER);
      const { items } = await this.collect<WeclappSalesOpenItem>(
        '/salesOpenItem',
        { 'salesInvoiceId-in': JSON.stringify(ids) },
        Number.POSITIVE_INFINITY
      );
      openItems.push(...items);
    }
    return openItems;
  }

  async listTaxes(): Promise<WeclappTax[]> {
    return (await this.collect<WeclappTax>('/tax', {}, Number.POSITIVE_INFINITY)).items;
  }

  async listCurrencies(): Promise<WeclappCurrency[]> {
    return (await this.collect<WeclappCurrency>('/currency', {}, Number.POSITIVE_INFINITY)).items;
  }

  async getCompanyCurrency(): Promise<WeclappCurrency | undefined> {
    return (await this.get<{ result?: WeclappCurrency }>('/currency/companyCurrency')).result;
  }

  /** One cheap request per resource, used by the connection test. */
  async probe(resource: 'salesInvoice' | 'salesOpenItem'): Promise<void> {
    await this.get(`/${resource}`, { pageSize: 1, properties: 'id' });
  }

  /**
   * Download the latest sales invoice PDF as base64. Uses the runtime fetch
   * bridge's base64 response mode so the binary content survives the isolate
   * boundary intact.
   */
  async downloadSalesInvoicePdf(salesInvoiceId: string): Promise<string> {
    const response = await requestResponseWithRetry(
      `${this.baseUrl}/salesInvoice/id/${encodeURIComponent(salesInvoiceId)}/downloadLatestSalesInvoicePdf`,
      { method: 'GET', headers: this.headers('application/pdf'), responseType: 'base64' },
      { method: 'GET', createError }
    );
    const base64: string = await response.text();
    if (!base64) {
      throw new WeclappApiError('weclapp invoice PDF download returned an empty body', response.status, '');
    }
    return base64;
  }
}
