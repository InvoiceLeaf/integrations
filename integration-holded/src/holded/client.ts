import { requestResponseWithRetry, requestWithRetry, trimToUndefined } from '@invoiceleaf/integration-sdk';

/** Holded API v2 (https://www.holded.com/developers). */
const API_BASE_URL = 'https://api.holded.com/api/v2';

/** Base64 of "%PDF-", the start of every PDF file. */
const PDF_BASE64_PREFIX = 'JVBERi0';

/** Payment status of an invoice (`status`). */
export type HoldedInvoiceStatus = 'pending' | 'partial' | 'completed' | 'cancelled' | 'failed';

export interface HoldedInvoiceLine {
  name?: string | null;
  description?: string | null;
  /** Unit price. */
  price?: string | number | null;
  units?: string | number | null;
  /** Discount percentage of the line. */
  discount?: string | number | null;
  /** Primary tax percentage of the line. */
  tax?: string | number | null;
  /** Identifiers of the taxes applied to the line. */
  taxes?: string[] | null;
  /** Retention (withholding) percentage of the line. */
  retention?: string | number | null;
  /** A supply expense (suplido) paid on behalf of the client, outside the tax base. */
  supplied?: boolean | null;
}

export interface HoldedPaymentDetail {
  id: string;
  amount?: string | number | null;
  date?: string | null;
}

export interface HoldedInvoice {
  id: string;
  document_number?: string | null;
  contact_id?: string | null;
  contact_name?: string | null;
  /** Issue date. */
  date?: string | null;
  due_date?: string | null;
  /** Sum of the line amounts before tax and discounts. */
  subtotal?: string | number | null;
  /** Total discount of the document. */
  discount?: string | number | null;
  /** Total tax amount. */
  tax?: string | number | null;
  total?: string | number | null;
  currency?: string | null;
  /** Document currency per account currency; 1 when both are the same. */
  currency_change?: string | number | null;
  status?: HoldedInvoiceStatus | string | null;
  lines?: HoldedInvoiceLine[] | null;
  payments_total?: string | number | null;
  payments_pending?: string | number | null;
  /** Only returned by the single invoice endpoint. */
  payments_detail?: HoldedPaymentDetail[] | null;
}

export interface HoldedPage<T> {
  items?: T[];
  has_more?: boolean;
  cursor?: string | null;
}

export interface HoldedContact {
  id: string;
  name?: string | null;
  trade_name?: string | null;
  /** Tax identification number (NIF/CIF). */
  code?: string | null;
  /** EU VAT number. */
  vat_number?: string | null;
  email?: string | null;
  phone?: string | null;
  mobile?: string | null;
  website?: string | null;
  bill_address?: {
    address?: string | null;
    city?: string | null;
    postal_code?: string | null;
    province?: string | null;
    country?: string | null;
    country_code?: string | null;
  } | null;
}

export class HoldedApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = 'HoldedApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

/** Holded errors are problem documents: `{ type, title, status, detail }`. */
function errorMessage(status: number, responseBody: string): string {
  let detail: string | undefined;
  try {
    const parsed = JSON.parse(responseBody) as { detail?: unknown; title?: unknown };
    if (typeof parsed.detail === 'string') {
      detail = trimToUndefined(parsed.detail);
    }
    if (!detail && typeof parsed.title === 'string') {
      detail = trimToUndefined(parsed.title);
    }
  } catch {
    // Not JSON: report the status only.
  }
  return detail
    ? `Holded API request failed with status ${status}: ${detail}`
    : `Holded API request failed with status ${status}`;
}

function createError(_message: string, status: number, responseBody: string): HoldedApiError {
  return new HoldedApiError(errorMessage(status, responseBody), status, responseBody);
}

/**
 * Holded API client. Every call counts against the account's per-minute and
 * monthly API limits (shared by all keys of the account), so the client
 * counts its requests and refuses new ones once `requestBudget` is spent.
 */
export class HoldedClient {
  private readonly apiKey: string;
  private remaining: number;

  constructor(apiKey: string, requestBudget = Number.POSITIVE_INFINITY) {
    this.apiKey = apiKey;
    this.remaining = requestBudget;
  }

  /** Requests this client may still send. */
  get requestsLeft(): number {
    return this.remaining;
  }

  private headers(accept: string): Record<string, string> {
    return { Authorization: `Bearer ${this.apiKey}`, Accept: accept };
  }

  private url(path: string, params: Record<string, string | number | undefined> = {}): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === '') continue;
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    return `${API_BASE_URL}${path}${parts.length > 0 ? `?${parts.join('&')}` : ''}`;
  }

  private spend(): void {
    if (this.remaining < 1) {
      throw new Error('Holded request budget for this run is spent');
    }
    this.remaining -= 1;
  }

  private async get<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
    this.spend();
    return requestWithRetry<T>(
      this.url(path, params),
      { method: 'GET', headers: this.headers('application/json') },
      { method: 'GET', createError }
    );
  }

  /**
   * Lists approved (not draft) invoices issued on or after `fromDate`, oldest
   * first, one page at a time.
   */
  async listInvoices(options: {
    fromDate?: string;
    limit: number;
    cursor?: string;
  }): Promise<HoldedPage<HoldedInvoice>> {
    return this.get<HoldedPage<HoldedInvoice>>('/invoices', {
      approval_status: 'approved',
      start_date: options.fromDate,
      sort: 'date',
      limit: options.limit,
      cursor: options.cursor,
    });
  }

  /** The full invoice, including `payments_detail`. */
  async getInvoice(invoiceId: string): Promise<HoldedInvoice> {
    return this.get<HoldedInvoice>(`/invoices/${encodeURIComponent(invoiceId)}`);
  }

  async getContact(contactId: string): Promise<HoldedContact> {
    return this.get<HoldedContact>(`/contacts/${encodeURIComponent(contactId)}`);
  }

  /** Reads one contact; used to check the `contacts:contacts.read` permission. */
  async listContacts(limit: number): Promise<HoldedPage<HoldedContact>> {
    return this.get<HoldedPage<HoldedContact>>('/contacts', { limit });
  }

  /** Downloads the invoice PDF and returns it base64-encoded. */
  async downloadInvoicePdf(invoiceId: string): Promise<string> {
    this.spend();
    const response = await requestResponseWithRetry(
      this.url(`/invoices/${encodeURIComponent(invoiceId)}/pdf`),
      { method: 'GET', headers: this.headers('application/pdf'), responseType: 'base64' },
      // The error body would be base64 as well, so it is left out.
      { method: 'GET', createError, includeBodyInError: false }
    );
    const base64 = (await response.text()).trim();
    if (!base64.startsWith(PDF_BASE64_PREFIX)) {
      throw new HoldedApiError('Holded did not return a PDF file', response.status, '');
    }
    return base64;
  }
}
