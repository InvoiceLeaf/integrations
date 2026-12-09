import { requestResponseWithRetry, requestWithRetry, trimToUndefined } from '@invoiceleaf/integration-sdk';

/** The hosted Invoice Ninja service. Self-hosted installs enter their own address. */
export const DEFAULT_INVOICE_NINJA_URL = 'https://invoicing.co';

/** Base64 of "%PDF-", the start of every PDF file. */
const PDF_BASE64_PREFIX = 'JVBERi0';

/** Invoice status ids (App\Models\Invoice::STATUS_*). */
export const INVOICE_STATUS = {
  DRAFT: '1',
  SENT: '2',
  PARTIAL: '3',
  PAID: '4',
  CANCELLED: '5',
  REVERSED: '6',
} as const;

/** Payment status ids (App\Models\Payment::STATUS_*). */
export const PAYMENT_STATUS = {
  PENDING: '1',
  CANCELLED: '2',
  FAILED: '3',
  COMPLETED: '4',
  PARTIALLY_REFUNDED: '5',
  REFUNDED: '6',
} as const;

export interface InvoiceNinjaLineItem {
  quantity?: number | string;
  cost?: number | string;
  product_key?: string;
  notes?: string;
  tax_name1?: string;
  tax_rate1?: number | string;
  tax_name2?: string;
  tax_rate2?: number | string;
  tax_name3?: string;
  tax_rate3?: number | string;
  /** Net line total; the gross total when the invoice uses inclusive taxes. */
  line_total?: number | string;
  /** Line total including taxes. */
  gross_line_total?: number | string;
  tax_amount?: number | string;
  is_optional?: boolean;
}

export interface InvoiceNinjaContact {
  first_name?: string;
  last_name?: string;
  email?: string;
  is_primary?: boolean;
}

export interface InvoiceNinjaClient {
  id: string;
  name?: string;
  display_name?: string;
  website?: string;
  phone?: string;
  address1?: string;
  address2?: string;
  city?: string;
  state?: string;
  postal_code?: string;
  country_id?: string | number;
  vat_number?: string;
  id_number?: string;
  settings?: { currency_id?: string | number };
  contacts?: InvoiceNinjaContact[];
}

/** Links a payment to one invoice (or credit) with the amount applied to it. */
export interface InvoiceNinjaPaymentable {
  id: string;
  invoice_id?: string;
  credit_id?: string;
  payment_id?: string;
  amount?: number | string;
  refunded?: number | string;
  archived_at?: number;
}

export interface InvoiceNinjaPayment {
  id: string;
  number?: string;
  amount?: number | string;
  refunded?: number | string;
  date?: string;
  status_id?: string | number;
  is_deleted?: boolean;
  transaction_reference?: string;
  currency_id?: string | number;
  created_at?: number;
  paymentables?: InvoiceNinjaPaymentable[];
}

export interface InvoiceNinjaInvoice {
  id: string;
  number?: string;
  status_id?: string | number;
  /** Invoice date, YYYY-MM-DD. */
  date?: string;
  /** Due date, YYYY-MM-DD or an empty string. */
  due_date?: string;
  /** Invoice total including taxes. */
  amount?: number | string;
  /** Amount still due. */
  balance?: number | string;
  total_taxes?: number | string;
  uses_inclusive_taxes?: boolean;
  discount?: number | string;
  tax_name1?: string;
  tax_rate1?: number | string;
  tax_name2?: string;
  tax_rate2?: number | string;
  tax_name3?: string;
  tax_rate3?: number | string;
  custom_surcharge1?: number | string;
  custom_surcharge2?: number | string;
  custom_surcharge3?: number | string;
  custom_surcharge4?: number | string;
  client_id?: string;
  /** Unix seconds. */
  updated_at: number;
  /** Unix seconds; 0 unless archived. */
  archived_at?: number;
  is_deleted?: boolean;
  line_items?: InvoiceNinjaLineItem[];
  /** Present with `include=client`. */
  client?: InvoiceNinjaClient;
  /** Present with `include=payments`. */
  payments?: InvoiceNinjaPayment[];
}

export interface InvoiceNinjaList<T> {
  data: T[];
  meta?: {
    pagination?: {
      total?: number;
      count?: number;
      per_page?: number;
      current_page?: number;
      total_pages?: number;
    };
  };
}

export interface InvoiceNinjaStatics {
  currencies?: Array<{ id: string | number; code?: string; precision?: number | string }>;
  countries?: Array<{ id: string | number; iso_3166_2?: string }>;
}

export interface InvoiceNinjaPing {
  company_name?: string;
  user_name?: string;
}

export class InvoiceNinjaApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = 'InvoiceNinjaApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Validates the user-entered Invoice Ninja address and returns its origin
 * (`https://host[:port]`). Only HTTPS origins are accepted: no path, query,
 * credentials or other scheme, so requests cannot be pointed anywhere but the
 * Invoice Ninja API of that host. An empty value means the hosted service.
 */
export function normalizeBaseUrl(value: string | undefined): string {
  const raw = trimToUndefined(value);
  if (!raw) {
    return DEFAULT_INVOICE_NINJA_URL;
  }
  const invalid = new Error(
    'The Invoice Ninja URL must be an HTTPS address without a path, for example https://invoicing.example.com.'
  );
  const match = /^https:\/\/([^/:?#@\\\s]+)(?::(\d{1,5}))?\/?$/i.exec(raw);
  if (!match) {
    throw invalid;
  }
  const host = match[1]!.toLowerCase();
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((label) => HOST_LABEL.test(label))) {
    throw invalid;
  }
  const port = match[2] === undefined ? undefined : Number(match[2]);
  if (port !== undefined && (port < 1 || port > 65535)) {
    throw invalid;
  }
  return port === undefined || port === 443 ? `https://${host}` : `https://${host}:${port}`;
}

function errorMessage(status: number, responseBody: string): string {
  let detail: string | undefined;
  try {
    const parsed = JSON.parse(responseBody) as { message?: unknown };
    if (typeof parsed.message === 'string') {
      detail = trimToUndefined(parsed.message);
    }
  } catch {
    // Not JSON (an HTML error page, for example): report the status only.
  }
  return detail
    ? `Invoice Ninja API request failed with status ${status}: ${detail}`
    : `Invoice Ninja API request failed with status ${status}`;
}

function createError(_message: string, status: number, responseBody: string): InvoiceNinjaApiError {
  return new InvoiceNinjaApiError(errorMessage(status, responseBody), status, responseBody);
}

export class InvoiceNinjaClient {
  private readonly apiToken: string;
  private readonly baseUrl: string;

  /** `baseUrl` must come from {@link normalizeBaseUrl}. */
  constructor(apiToken: string, baseUrl: string) {
    this.apiToken = apiToken;
    this.baseUrl = baseUrl;
  }

  private headers(): Record<string, string> {
    return {
      'X-API-TOKEN': this.apiToken,
      'X-Requested-With': 'XMLHttpRequest',
      Accept: 'application/json',
    };
  }

  private url(path: string, params: Record<string, string | number | undefined> = {}): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === '') continue;
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    return `${this.baseUrl}/api/v1${path}${parts.length > 0 ? `?${parts.join('&')}` : ''}`;
  }

  private async get<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
    return requestWithRetry<T>(
      this.url(path, params),
      { method: 'GET', headers: this.headers() },
      { method: 'GET', createError }
    );
  }

  /** Returns the company and user name the token belongs to. */
  async ping(): Promise<InvoiceNinjaPing> {
    return this.get<InvoiceNinjaPing>('/ping');
  }

  /** Currencies and countries, used to turn Invoice Ninja ids into ISO codes. */
  async getStatics(): Promise<InvoiceNinjaStatics> {
    return this.get<InvoiceNinjaStatics>('/statics');
  }

  /**
   * Lists active (not archived, not deleted) sent, partially paid and paid
   * invoices updated at or after `updatedSince`, oldest change first, with
   * their client and payments.
   */
  async listInvoices(options: {
    updatedSince: number;
    page: number;
    perPage: number;
  }): Promise<InvoiceNinjaList<InvoiceNinjaInvoice>> {
    return this.get<InvoiceNinjaList<InvoiceNinjaInvoice>>('/invoices', {
      include: 'client,payments',
      status: 'active',
      client_status: 'paid,unpaid',
      updated_at: options.updatedSince,
      sort: 'updated_at|asc',
      per_page: options.perPage,
      page: options.page,
    });
  }

  /** Downloads the invoice PDF and returns it base64-encoded. */
  async downloadInvoicePdf(invoiceId: string): Promise<string> {
    const response = await requestResponseWithRetry(
      this.url(`/invoices/${encodeURIComponent(invoiceId)}/download`),
      { method: 'GET', headers: this.headers(), responseType: 'base64' },
      // The error body would be base64 as well, so it is left out.
      { method: 'GET', createError, includeBodyInError: false }
    );
    const base64 = (await response.text()).trim();
    if (!base64.startsWith(PDF_BASE64_PREFIX)) {
      throw new InvoiceNinjaApiError('Invoice Ninja did not return a PDF file', response.status, '');
    }
    return base64;
  }
}
