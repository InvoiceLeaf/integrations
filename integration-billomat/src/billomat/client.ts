import { firstFinite, requestResponseWithRetry, trimToUndefined } from '@invoiceleaf/integration-sdk';
import { asArray, isRecord } from './values.js';

/** Billomat's default page size; the maximum is 1000. */
const PAGE_SIZE = 100;
/** New records get higher IDs, so paging in ID order does not shift while records are added. */
const ORDER_BY = 'id ASC';
/** Base64 of `%PDF`, the start of every PDF file. */
const PDF_BASE64_PREFIX = 'JVBER';

export interface BillomatTax {
  name?: string;
  rate?: string;
  amount?: string;
  amount_rounded?: string;
  amount_net?: string;
  amount_net_rounded?: string;
}

export interface BillomatInvoice {
  id: string;
  client_id?: string;
  created?: string;
  updated?: string;
  invoice_number?: string;
  /** DRAFT, OPEN, OVERDUE, PAID or CANCELED. */
  status?: string;
  date?: string;
  due_date?: string;
  title?: string;
  label?: string;
  total_net?: string;
  total_gross?: string;
  /** NET or GROSS: whether item unit prices are net or gross. */
  net_gross?: string;
  paid_amount?: string;
  open_amount?: string;
  currency_code?: string;
  /** Set on a correction invoice: the ID of the invoice it corrects. */
  invoice_id?: string;
  /** `{ tax: BillomatTax | BillomatTax[] }`, or `""` without taxes. */
  taxes?: unknown;
}

export interface BillomatInvoiceItem {
  id: string;
  position?: string;
  unit?: string;
  quantity?: string;
  unit_price?: string;
  tax_name?: string;
  tax_rate?: string;
  title?: string;
  description?: string;
  total_net?: string;
  total_gross?: string;
}

export interface BillomatPayment {
  id: string;
  created?: string;
  invoice_id?: string;
  date?: string;
  amount?: string;
  comment?: string;
  /** BANK_TRANSFER, CASH, PAYPAL, ..., or INVOICE_CORRECTION / CREDIT_NOTE. */
  type?: string;
  currency_code?: string;
}

export interface BillomatClientRecord {
  id: string;
  name?: string;
  first_name?: string;
  last_name?: string;
  email?: string;
  street?: string;
  zip?: string;
  city?: string;
  state?: string;
  country_code?: string;
  vat_number?: string;
  tax_number?: string;
  phone?: string;
  www?: string;
}

export class BillomatApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = 'BillomatApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

/** The error text from a Billomat error body (`{"errors":{"error":"..."}}`), if any. */
function errorText(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    const errors = isRecord(parsed) ? parsed.errors : undefined;
    const error = isRecord(errors) ? errors.error : undefined;
    const texts = (Array.isArray(error) ? error : [error]).filter((text): text is string => typeof text === 'string');
    return texts.length > 0 ? texts.join('; ') : undefined;
  } catch {
    return undefined;
  }
}

function createBillomatError(_message: string, status: number, responseBody: string): BillomatApiError {
  const detail = errorText(responseBody);
  let message: string;
  if (status === 401) {
    message = 'Billomat rejected the API key (HTTP 401). Check the key and that API access is enabled for the user.';
  } else if (status === 403) {
    message =
      'Billomat denied access (HTTP 403). Check that API access is enabled for the user; the API needs the Business plan or higher.';
  } else if (status === 429) {
    message = 'Billomat rate limit reached (HTTP 429).';
  } else {
    message = `Billomat API request failed with status ${status}.`;
  }
  return new BillomatApiError(detail ? `${message} ${detail}` : message, status, responseBody);
}

/**
 * Normalize the Billomat ID setting: accepts `mycompany`,
 * `mycompany.billomat.net` or `https://mycompany.billomat.net/...`.
 * Returns `undefined` when the value is not a valid subdomain.
 */
export function normalizeBillomatId(value: string | undefined): string | undefined {
  const trimmed = trimToUndefined(value)?.toLowerCase();
  if (!trimmed) {
    return undefined;
  }
  const host = trimmed.replace(/^https?:\/\//, '').split('/')[0]!;
  const id = host.endsWith('.billomat.net') ? host.slice(0, -'.billomat.net'.length) : host;
  return /^[a-z0-9][a-z0-9-]*$/.test(id) ? id : undefined;
}

type QueryParams = Record<string, string | number | undefined>;

export class BillomatClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;

  /**
   * Requests left in the current 15-minute quota window, from the
   * `X-Rate-Limit-Remaining` header of the last response.
   */
  public rateLimitRemaining: number | undefined;

  constructor(apiKey: string, billomatId: string) {
    this.apiKey = apiKey;
    this.baseUrl = `https://${billomatId}.billomat.net/api`;
  }

  private buildUrl(path: string, params: QueryParams): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === '') continue;
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    return `${this.baseUrl}${path}${parts.length > 0 ? `?${parts.join('&')}` : ''}`;
  }

  private async request(path: string, params: QueryParams, init: RequestInit): Promise<string> {
    const response = await requestResponseWithRetry(
      this.buildUrl(path, params),
      { method: 'GET', ...init },
      { method: 'GET', createError: createBillomatError }
    );
    const remaining = firstFinite(response.headers.get('x-rate-limit-remaining'));
    if (remaining !== undefined) {
      this.rateLimitRemaining = remaining;
    }
    return response.text();
  }

  private async getJson(path: string, params: QueryParams = {}): Promise<Record<string, unknown>> {
    const body = await this.request(path, params, {
      headers: { 'X-BillomatApiKey': this.apiKey, Accept: 'application/json' },
    });
    try {
      const parsed: unknown = JSON.parse(body);
      return isRecord(parsed) ? parsed : {};
    } catch {
      throw new BillomatApiError('Billomat returned a response that is not JSON.', 200, body.slice(0, 500));
    }
  }

  /** Read every page of a list resource such as `{"invoices": {"invoice": [...], "@total": "12"}}`. */
  private async listAll<T>(path: string, listKey: string, itemKey: string, params: QueryParams): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; ; page += 1) {
      const body = await this.getJson(path, { ...params, per_page: PAGE_SIZE, page });
      const list = body[listKey];
      const pageItems = asArray<T>(isRecord(list) ? list[itemKey] : undefined);
      items.push(...pageItems);
      const total = isRecord(list) ? firstFinite(list['@total'] as string | undefined) : undefined;
      if (pageItems.length < PAGE_SIZE || (total !== undefined && page * PAGE_SIZE >= total)) {
        return items;
      }
    }
  }

  /** Number of invoices in the account (one request, used to test the connection). */
  async countInvoices(): Promise<number | undefined> {
    const body = await this.getJson('/invoices', { per_page: 1 });
    const list = body.invoices;
    return isRecord(list) ? firstFinite(list['@total'] as string | undefined) : undefined;
  }

  /** Invoices dated on or after `from` (YYYY-MM-DD) with one of the given comma-separated statuses. */
  async listInvoices(options: { from: string; status: string }): Promise<BillomatInvoice[]> {
    return this.listAll<BillomatInvoice>('/invoices', 'invoices', 'invoice', {
      status: options.status,
      from: options.from,
      order_by: ORDER_BY,
    });
  }

  async listInvoiceItems(invoiceId: string): Promise<BillomatInvoiceItem[]> {
    const items = await this.listAll<BillomatInvoiceItem>('/invoice-items', 'invoice-items', 'invoice-item', {
      invoice_id: invoiceId,
    });
    return items.sort((a, b) => (firstFinite(a.position) ?? 0) - (firstFinite(b.position) ?? 0));
  }

  /** Payments of one invoice, or all payments dated on or after `from` (YYYY-MM-DD). */
  async listPayments(options: { invoiceId?: string; from?: string }): Promise<BillomatPayment[]> {
    return this.listAll<BillomatPayment>('/invoice-payments', 'invoice-payments', 'invoice-payment', {
      invoice_id: options.invoiceId,
      from: options.from,
      order_by: ORDER_BY,
    });
  }

  async getClient(clientId: string): Promise<BillomatClientRecord> {
    const body = await this.getJson(`/clients/${encodeURIComponent(clientId)}`);
    if (!isRecord(body.client)) {
      throw new BillomatApiError(`Billomat returned no client ${clientId}.`, 200, '');
    }
    return body.client as unknown as BillomatClientRecord;
  }

  /** The invoice PDF, base64-encoded (`format=pdf` returns the file itself). */
  async downloadInvoicePdf(invoiceId: string): Promise<string> {
    const base64 = await this.request(
      `/invoices/${encodeURIComponent(invoiceId)}/pdf`,
      { format: 'pdf' },
      { headers: { 'X-BillomatApiKey': this.apiKey }, responseType: 'base64' }
    );
    if (!base64.startsWith(PDF_BASE64_PREFIX)) {
      throw new BillomatApiError(`Billomat returned no PDF for invoice ${invoiceId}.`, 200, '');
    }
    return base64;
  }
}
