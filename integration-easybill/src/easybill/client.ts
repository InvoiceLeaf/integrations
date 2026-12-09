import { requestResponseWithRetry, requestWithRetry } from '@invoiceleaf/integration-sdk';

export const EASYBILL_API_BASE_URL = 'https://api.easybill.de/rest/v1';

/** easybill rejects request lines over 4094 bytes, so payment lookups are split. */
const DOCUMENT_IDS_PER_PAYMENT_REQUEST = 100;
const PAYMENTS_PAGE_SIZE = 1000;

/** Pagination envelope of every easybill list resource. */
export interface EasybillList<T> {
  page: number;
  pages: number;
  limit: number;
  total: number;
  items: T[];
}

/** Customer fields read from a document's `customer_snapshot`. */
export interface EasybillCustomer {
  id?: number;
  number?: string | null;
  company_name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  display_name?: string | null;
  emails?: string[] | null;
  street?: string | null;
  zip_code?: string | null;
  city?: string | null;
  country?: string | null;
  vat_identifier?: string | null;
  tax_number?: string | null;
  phone_1?: string | null;
  internet?: string | null;
}

/** Billing address printed on a document. */
export interface EasybillDocumentAddress {
  company_name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  street?: string | null;
  zip_code?: string | null;
  city?: string | null;
  country?: string | null;
}

export interface EasybillDocumentPosition {
  /** POSITION, POSITION_NOCALC (shown but not charged) or TEXT. */
  type?: string | null;
  number?: string | null;
  description?: string | null;
  quantity?: number | null;
  /** Prices are in cents, as floats. */
  single_price_net?: number | null;
  vat_percent?: number | null;
  total_price_net?: number | null;
  total_price_gross?: number | null;
}

export interface EasybillDocument {
  id: number;
  type?: string | null;
  number?: string | null;
  title?: string | null;
  is_draft?: boolean | null;
  document_date?: string | null;
  due_date?: string | null;
  edited_at?: string | null;
  currency?: string | null;
  /** Gross total in cents. */
  amount?: number | null;
  /** Net total in cents. */
  amount_net?: number | null;
  /** Sum of the recorded payments in cents. */
  paid_amount?: number | null;
  paid_at?: string | null;
  /** Set on an invoice that was cancelled by a cancellation invoice (STORNO). */
  cancel_id?: number | null;
  customer_id?: number | null;
  customer_snapshot?: EasybillCustomer | null;
  address?: EasybillDocumentAddress | null;
  items?: EasybillDocumentPosition[] | null;
}

export interface EasybillDocumentPayment {
  id: number;
  document_id: number;
  /** Amount in cents. */
  amount: number;
  payment_at?: string | null;
  type?: string | null;
  provider?: string | null;
  reference?: string | null;
  notice?: string | null;
}

export class EasybillApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = 'EasybillApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

/** True when easybill refused a request because the plan's request limit was reached. */
export function isRateLimited(error: unknown): boolean {
  return error instanceof EasybillApiError && error.status === 429;
}

function createError(_message: string, status: number, responseBody: string): EasybillApiError {
  let detail: string | undefined;
  try {
    const parsed = JSON.parse(responseBody) as { message?: unknown };
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      detail = parsed.message.trim();
    }
  } catch {
    // Not JSON; the status code alone describes the failure.
  }
  const message = `easybill API request failed with status ${status}${detail ? `: ${detail}` : ''}`;
  return new EasybillApiError(message, status, responseBody.slice(0, 500));
}

/**
 * Convert an easybill amount in cents (an integer, or a float for item
 * prices) to a decimal string in the currency's major unit. Shifts the
 * decimal point on the digits instead of dividing, so no float error leaks
 * into the result; sub-cent precision of item prices is kept.
 */
export function centsToDecimalString(cents: number): string {
  if (!Number.isFinite(cents)) {
    throw new Error(`Invalid easybill amount: ${cents}`);
  }
  const [whole = '0', fraction = ''] = Math.abs(cents).toFixed(4).split('.');
  const padded = whole.padStart(3, '0');
  const major = padded.slice(0, -2).replace(/^0+(?=\d)/, '');
  const minor = padded.slice(-2) + fraction.replace(/0+$/, '');
  const negative = cents < 0 && /[1-9]/.test(major + minor);
  return `${negative ? '-' : ''}${major}.${minor}`;
}

export class EasybillClient {
  private readonly apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  private async get<T>(pathAndQuery: string): Promise<T> {
    return requestWithRetry<T>(
      `${EASYBILL_API_BASE_URL}${pathAndQuery}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
        },
      },
      { method: 'GET', createError }
    );
  }

  /** Number of finalized invoices visible to the API key (one cheap request). */
  async countInvoices(): Promise<number> {
    const list = await this.get<EasybillList<EasybillDocument>>('/documents?type=INVOICE&is_draft=0&limit=1');
    return list.total;
  }

  /**
   * One page of finalized invoices whose `edited_at` day lies in the
   * inclusive range, ordered by creation (easybill's default sort).
   */
  async listInvoices(options: {
    editedFrom: string;
    editedTo: string;
    page: number;
    limit: number;
  }): Promise<EasybillList<EasybillDocument>> {
    // easybill separates the two days of a date range with a comma.
    const editedAt = `${encodeURIComponent(options.editedFrom)},${encodeURIComponent(options.editedTo)}`;
    return this.get<EasybillList<EasybillDocument>>(
      `/documents?type=INVOICE&is_draft=0&edited_at=${editedAt}&limit=${options.limit}&page=${options.page}`
    );
  }

  /** All payments recorded on the given documents. */
  async listPayments(documentIds: number[]): Promise<EasybillDocumentPayment[]> {
    const payments: EasybillDocumentPayment[] = [];
    for (let start = 0; start < documentIds.length; start += DOCUMENT_IDS_PER_PAYMENT_REQUEST) {
      const ids = documentIds.slice(start, start + DOCUMENT_IDS_PER_PAYMENT_REQUEST).join(',');
      for (let page = 1; ; page += 1) {
        const list = await this.get<EasybillList<EasybillDocumentPayment>>(
          `/document-payments?document_id=${ids}&limit=${PAYMENTS_PAGE_SIZE}&page=${page}`
        );
        payments.push(...(list.items ?? []));
        if (page >= list.pages || (list.items ?? []).length === 0) {
          break;
        }
      }
    }
    return payments;
  }

  /**
   * Download the standard PDF of a document. Uses the runtime fetch bridge's
   * base64 response mode so the binary content survives the isolate boundary.
   */
  async downloadDocumentPdf(documentId: number): Promise<string> {
    const response = await requestResponseWithRetry(
      `${EASYBILL_API_BASE_URL}/documents/${documentId}/pdf`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.apiKey}` },
        responseType: 'base64',
      },
      // The error body would arrive base64-encoded, so it is left out.
      { method: 'GET', includeBodyInError: false, createError }
    );
    const base64 = await response.text();
    if (!base64) {
      throw new EasybillApiError('easybill returned an empty PDF', response.status, '');
    }
    return base64;
  }
}
