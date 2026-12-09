import { requestResponseWithRetry, requestWithRetry } from '@invoiceleaf/integration-sdk';

/** Largest page size the Papierkram list endpoints accept. */
export const MAX_PAGE_SIZE = 100;

export interface PapierkramList<T> {
  type?: string;
  page?: number;
  page_size?: number;
  total_pages?: number;
  total_entries?: number;
  has_more?: boolean;
  entries: T[];
}

export interface PapierkramBilling {
  company?: string | null;
  email?: string | null;
  ust_idnr?: string | null;
  street?: string | null;
  zip?: string | null;
  city?: string | null;
  /** Country name in German, e.g. "Deutschland". */
  country?: string | null;
}

/** Invoice as returned by `GET /income/invoices` (InvoiceFlat). */
export interface PapierkramInvoice {
  type?: string;
  id: number;
  name?: string | null;
  description?: string | null;
  document_date?: string | null;
  due_date?: string | null;
  invoice_no?: string | null;
  paid_at_date?: string | null;
  /** True when the line prices are gross prices. */
  gross?: boolean | null;
  /** Documented values include "draft" and "canceled". */
  state?: string | null;
  record_state?: string | null;
  total_net?: number | null;
  total_vat?: number | null;
  total_gross?: number | null;
  down_payment_total_gross?: number | null;
  /** Decimal string, e.g. "226.0". */
  outstanding_amount?: string | null;
  billing?: PapierkramBilling | null;
}

export interface PapierkramLineItem {
  /** "position" or "group" (a heading row without amounts). */
  type_of?: string | null;
  name?: string | null;
  description?: string | null;
  quantity?: number | null;
  unit?: string | null;
  price?: number | null;
  /** E.g. "19%" or "0% Ohne USt (Kleinunternehmer)". */
  vat_rate?: string | null;
  total_net?: number | null;
  total_vat?: number | null;
  total_gross?: number | null;
}

export interface PapierkramDocumentCharge {
  /** "document_discount" or "document_surcharge". */
  type_of?: string | null;
  name?: string | null;
  /** Net amount of the discount or surcharge. */
  discount_calculated?: number | null;
}

/** Invoice as returned by `GET /income/invoices/{id}` (InvoiceWithDetailedEmbeds). */
export interface PapierkramInvoiceDetail extends PapierkramInvoice {
  customer?: { id: number; name?: string | null } | null;
  line_items?: PapierkramLineItem[] | null;
  document_charges?: PapierkramDocumentCharge[] | null;
}

export class PapierkramApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = 'PapierkramApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

function createError(_message: string, status: number, responseBody: string): PapierkramApiError {
  let detail = '';
  try {
    const parsed = JSON.parse(responseBody) as { message?: unknown };
    if (typeof parsed.message === 'string') {
      detail = `: ${parsed.message}`;
    }
  } catch {
    // Body is not JSON; the status is enough.
  }
  let hint = '';
  if (status === 401) {
    hint = ' Check the API token and the account subdomain.';
  } else if (status === 429) {
    hint = ' Papierkram rate limit reached or the monthly API credits are used up.';
  }
  return new PapierkramApiError(
    `Papierkram API request failed with status ${status}${detail}.${hint}`,
    status,
    responseBody
  );
}

export class PapierkramClient {
  private readonly baseUrl: string;
  private readonly apiToken: string;

  constructor(subdomain: string, apiToken: string) {
    this.baseUrl = `https://${subdomain}.papierkram.de/api/v1`;
    this.apiToken = apiToken;
  }

  private buildQuery(params: Record<string, string | number | undefined>): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === '') continue;
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    return parts.length > 0 ? `?${parts.join('&')}` : '';
  }

  private async get<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
    return requestWithRetry<T>(
      `${this.baseUrl}${path}${this.buildQuery(params)}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${this.apiToken}`,
        },
      },
      { method: 'GET', createError }
    );
  }

  /** List sales invoices. Costs no API credits. */
  async listInvoices(options: {
    documentDateFrom?: string;
    page?: number;
    pageSize?: number;
  }): Promise<PapierkramList<PapierkramInvoice>> {
    return this.get<PapierkramList<PapierkramInvoice>>('/income/invoices', {
      document_date_range_start: options.documentDateFrom,
      page: options.page ?? 1,
      page_size: options.pageSize ?? MAX_PAGE_SIZE,
    });
  }

  /** Get one invoice with customer, line items and document charges. Costs no API credits. */
  async getInvoice(id: number): Promise<PapierkramInvoiceDetail> {
    return this.get<PapierkramInvoiceDetail>(`/income/invoices/${encodeURIComponent(String(id))}`);
  }

  /**
   * Download the invoice PDF as base64. PDF downloads consume API credits.
   * Uses the runtime fetch bridge's base64 response mode so the binary
   * content survives the isolate boundary intact.
   */
  async downloadInvoicePdf(id: number): Promise<string> {
    const response = await requestResponseWithRetry(
      `${this.baseUrl}/income/invoices/${encodeURIComponent(String(id))}/pdf`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/pdf',
          Authorization: `Bearer ${this.apiToken}`,
        },
        responseType: 'base64',
      },
      { method: 'GET', createError }
    );
    const base64: string = await response.text();
    if (!base64) {
      throw new PapierkramApiError('Papierkram invoice PDF download returned an empty body', response.status, '');
    }
    return base64;
  }
}
