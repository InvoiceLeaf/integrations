import { RETRYABLE_STATUSES, sleep } from '@invoiceleaf/integration-sdk';

export const QONTO_API_BASE_URL = 'https://thirdparty.qonto.com';

/**
 * Qonto sends no Retry-After header on 429 and asks for exponential backoff
 * with jitter (docs: Business API > Rate limits), so the client waits 1 s,
 * 2 s and 4 s before giving up.
 */
const RETRY_DELAYS_MS = [1000, 2000, 4000];
const RETRY_JITTER_MS = 250;

export interface QontoBankAccount {
  id: string;
  slug?: string;
  iban?: string;
  name?: string;
  currency?: string;
  status?: string;
  is_external_account?: boolean;
}

export interface QontoOrganization {
  id: string;
  name?: string;
  slug?: string;
  legal_name?: string | null;
  bank_accounts?: QontoBankAccount[];
}

export interface QontoAttachment {
  id: string;
  created_at?: string;
  file_name?: string;
  file_size?: string;
  file_content_type?: string;
  /** Pre-signed download URL, valid for 30 minutes. */
  url?: string;
}

export interface QontoTransaction {
  id: string;
  transaction_id?: string;
  amount?: number;
  amount_cents?: number;
  side?: string;
  currency?: string;
  label?: string;
  clean_counterparty_name?: string | null;
  settled_at?: string | null;
  emitted_at?: string;
  updated_at: string;
  status?: string;
  bank_account_id?: string;
  attachment_ids?: Array<string | null> | null;
  /** Present with `includes[]=attachments`. */
  attachments?: QontoAttachment[] | null;
}

export interface QontoSupplierInvoice {
  id: string;
  file_name?: string;
  invoice_number?: string | null;
  supplier_name?: string | null;
  total_amount?: { value?: string; currency?: string } | null;
  issue_date?: string | null;
  status?: string;
  attachment_id?: string | null;
  is_attachment_non_financial?: boolean;
  updated_at: string;
}

export interface QontoPagination {
  current_page: number;
  next_page: number | null;
  prev_page?: number | null;
  total_pages?: number;
  total_count?: number;
  per_page?: number;
}

export interface QontoTransactionPage {
  transactions: QontoTransaction[];
  meta: QontoPagination;
}

export interface QontoSupplierInvoicePage {
  supplier_invoices: QontoSupplierInvoice[];
  meta: QontoPagination;
}

export interface UpdatedWindowQuery {
  /** Inclusive lower bound on `updated_at` (ISO 8601). */
  updatedAtFrom: string;
  /** Upper bound on `updated_at` (ISO 8601). */
  updatedAtTo: string;
  page: number;
  perPage: number;
}

export class QontoApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = 'QontoApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

/** True for errors that mean the credentials are wrong; no further call can succeed. */
export function isQontoAuthError(error: unknown): boolean {
  return error instanceof QontoApiError && error.status === 401;
}

type QueryParam = [name: string, value: string | number | boolean];

export class QontoClient {
  private readonly authHeader: string;

  /**
   * Qonto's API key header is `<login>:<secret-key>` as plain text. It is not
   * HTTP Basic auth: no Base64 and no scheme prefix.
   */
  constructor(login: string, secretKey: string) {
    this.authHeader = `${login}:${secretKey}`;
  }

  /** `GET /v2/organization`: the organization and its Qonto bank accounts. */
  async getOrganization(): Promise<QontoOrganization> {
    const response = await this.get<{ organization?: QontoOrganization }>('/v2/organization');
    if (!response.organization) {
      throw new QontoApiError('Qonto organization response contained no organization', 200, '');
    }
    return response.organization;
  }

  /**
   * `GET /v2/transactions` for one bank account: completed transactions that
   * have at least one attachment, updated inside the window, oldest update
   * first, with the attachment metadata embedded.
   */
  async listTransactionsWithAttachments(
    bankAccountId: string,
    query: UpdatedWindowQuery
  ): Promise<QontoTransactionPage> {
    const response = await this.get<Partial<QontoTransactionPage>>('/v2/transactions', [
      ['bank_account_id', bankAccountId],
      ['status[]', 'completed'],
      ['with_attachments', true],
      ['includes[]', 'attachments'],
      ['updated_at_from', query.updatedAtFrom],
      ['updated_at_to', query.updatedAtTo],
      ['sort_by', 'updated_at:asc'],
      ['per_page', query.perPage],
      ['page', query.page],
    ]);
    return {
      transactions: response.transactions ?? [],
      meta: response.meta ?? { current_page: query.page, next_page: null },
    };
  }

  /** `GET /v2/supplier_invoices` updated inside the window, oldest update first. */
  async listSupplierInvoices(query: UpdatedWindowQuery): Promise<QontoSupplierInvoicePage> {
    const response = await this.get<Partial<QontoSupplierInvoicePage>>('/v2/supplier_invoices', [
      ['filter[updated_at_from]', query.updatedAtFrom],
      ['filter[updated_at_to]', query.updatedAtTo],
      ['sort_by', 'updated_at:asc'],
      ['per_page', query.perPage],
      ['page', query.page],
    ]);
    return {
      supplier_invoices: response.supplier_invoices ?? [],
      meta: response.meta ?? { current_page: query.page, next_page: null },
    };
  }

  /** `GET /v2/attachments/{id}`: attachment metadata with a fresh 30-minute download URL. */
  async getAttachment(attachmentId: string): Promise<QontoAttachment> {
    const response = await this.get<{ attachment?: QontoAttachment }>(
      `/v2/attachments/${encodeURIComponent(attachmentId)}`
    );
    if (!response.attachment) {
      throw new QontoApiError(`Qonto attachment ${attachmentId} response contained no attachment`, 200, '');
    }
    return response.attachment;
  }

  /**
   * Download an attachment file from its pre-signed URL. The URL is not a
   * Qonto API host, so no Authorization header is sent. The runtime's
   * base64 response mode keeps the binary content intact.
   */
  async downloadFile(url: string): Promise<string> {
    if (!url.startsWith('https://')) {
      throw new QontoApiError('Qonto attachment URL is not an https URL', 0, '');
    }
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(url, { method: 'GET', responseType: 'base64' });
      if (response.ok) {
        const base64 = await response.text();
        if (!base64) {
          throw new QontoApiError('Qonto attachment download returned an empty file', response.status, '');
        }
        return base64;
      }
      if (isRetryableStatus(response.status) && attempt < RETRY_DELAYS_MS.length) {
        await sleep(retryDelayMs(attempt));
        continue;
      }
      // The body of a failed base64 request is base64 too; it is not worth decoding.
      throw new QontoApiError(
        `Qonto attachment download failed with status ${response.status}`,
        response.status,
        ''
      );
    }
  }

  private async get<T>(path: string, query: QueryParam[] = []): Promise<T> {
    const url = `${QONTO_API_BASE_URL}${path}${buildQueryString(query)}`;
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: this.authHeader,
          Accept: 'application/json',
        },
      });
      const body = await response.text();

      if (response.ok) {
        if (body.length === 0) {
          return {} as T;
        }
        try {
          return JSON.parse(body) as T;
        } catch (parseError) {
          throw new QontoApiError(
            `Failed to parse Qonto response: ${String(parseError)}`,
            response.status,
            body.slice(0, 500)
          );
        }
      }

      if (isRetryableStatus(response.status) && attempt < RETRY_DELAYS_MS.length) {
        await sleep(retryDelayMs(attempt));
        continue;
      }
      throw new QontoApiError(describeFailure(path, response.status, body), response.status, body.slice(0, 500));
    }
  }
}

function isRetryableStatus(status: number): boolean {
  // Status 0 is how the runtime's fetch bridge reports network errors.
  return status === 0 || RETRYABLE_STATUSES.has(status);
}

function retryDelayMs(attempt: number): number {
  return RETRY_DELAYS_MS[attempt]! + Math.floor(Math.random() * RETRY_JITTER_MS);
}

/**
 * The isolate has no URLSearchParams. Keys keep their literal brackets
 * (`status[]`, `filter[updated_at_from]`) as in Qonto's examples; values are
 * percent-encoded, which matters for timestamps with a `+hh:mm` offset.
 */
function buildQueryString(query: QueryParam[]): string {
  if (query.length === 0) {
    return '';
  }
  return `?${query.map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`).join('&')}`;
}

function describeFailure(path: string, status: number, body: string): string {
  const detail = extractErrorDetail(body)?.replace(/[.\s]+$/, '');
  const suffix = detail ? `: ${detail}` : '';
  if (status === 401) {
    return `Qonto rejected the credentials (401)${suffix}. Check the login and the secret key.`;
  }
  if (status === 403) {
    return `Qonto denied access to ${path} (403)${suffix}.`;
  }
  if (status === 429) {
    return `Qonto rate limit reached on ${path} (429)${suffix}.`;
  }
  if (status === 0) {
    return `Could not reach Qonto for ${path}${body ? `: ${body.slice(0, 200)}` : ''}.`;
  }
  return `Qonto request ${path} failed with status ${status}${suffix}.`;
}

/** Qonto error bodies look like `{ "errors": [{ "code": "...", "detail": "..." }] }`. */
function extractErrorDetail(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { errors?: Array<{ code?: string; detail?: string }> };
    const details = (parsed.errors ?? [])
      .map((error) => error?.detail ?? error?.code)
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    return details.length > 0 ? details.join('; ') : undefined;
  } catch {
    return undefined;
  }
}
