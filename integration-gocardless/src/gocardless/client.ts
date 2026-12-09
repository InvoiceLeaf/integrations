import { requestWithRetry } from '@invoiceleaf/integration-sdk';

const LIVE_BASE_URL = 'https://api.gocardless.com';
const SANDBOX_BASE_URL = 'https://api-sandbox.gocardless.com';
/** The only released API version (docs.gocardless.com/docs/api-reference/making-requests). */
export const GOCARDLESS_VERSION = '2015-07-06';
const MAX_ATTEMPTS = 3;

export interface GoCardlessPayment {
  id: string;
  created_at?: string;
  /** Date the payment was or will be collected (YYYY-MM-DD). */
  charge_date?: string | null;
  /** Amount in the currency's lowest denomination (cents, pence). */
  amount: number;
  amount_refunded?: number | null;
  currency: string;
  description?: string | null;
  reference?: string | null;
  metadata?: Record<string, string> | null;
  status?: string | null;
  scheme?: string | null;
  links?: { mandate?: string; creditor?: string; payout?: string } | null;
}

export interface GoCardlessEvent {
  id: string;
  created_at: string;
  resource_type?: string;
  action?: string;
  links?: { payment?: string } | null;
}

export interface GoCardlessEventPage {
  events: GoCardlessEvent[];
  /** Linked resources requested via `include`. */
  linked?: { payments?: GoCardlessPayment[] } | null;
  meta?: {
    cursors?: { before?: string | null; after?: string | null } | null;
    limit?: number;
  } | null;
}

export interface GoCardlessMandate {
  id: string;
  links?: { customer?: string } | null;
}

export interface GoCardlessCustomer {
  id: string;
  email?: string | null;
  given_name?: string | null;
  family_name?: string | null;
  company_name?: string | null;
}

export class GoCardlessApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = 'GoCardlessApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

/**
 * Build a readable message from a GoCardless error body:
 * `{ "error": { "message": "...", "errors": [{ "reason": "..." }] } }`.
 */
export function describeGoCardlessError(status: number, responseBody: string): string {
  let detail: string | undefined;
  try {
    const parsed = JSON.parse(responseBody) as {
      error?: { message?: string; errors?: Array<{ reason?: string; message?: string }> };
    };
    const message = parsed.error?.message;
    const reason = parsed.error?.errors?.[0]?.reason;
    if (message) {
      detail = reason ? `${message} (${reason})` : message;
    }
  } catch {
    // Not JSON; fall back to the status only.
  }
  const prefix =
    status === 401
      ? 'GoCardless rejected the access token'
      : status === 403
        ? 'The GoCardless access token is not allowed to read this resource'
        : `GoCardless API request failed with status ${status}`;
  return detail ? `${prefix}: ${detail}` : prefix;
}

/**
 * Convert an amount in the lowest denomination to a decimal string in the
 * major unit without floating point math. Every currency GoCardless supports
 * (AUD, CAD, DKK, EUR, GBP, NZD, SEK, USD) has two decimal places.
 */
export function minorUnitsToDecimalString(amount: number): string {
  if (!Number.isInteger(amount)) {
    throw new Error(`Invalid GoCardless amount: ${amount}`);
  }
  const negative = amount < 0;
  const minor = Math.abs(amount);
  const major = Math.trunc(minor / 100);
  const cents = String(minor % 100).padStart(2, '0');
  return `${negative ? '-' : ''}${major}.${cents}`;
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

export class GoCardlessClient {
  private readonly baseUrl: string;
  private readonly accessToken: string;

  constructor(accessToken: string, environment?: string) {
    this.accessToken = accessToken;
    this.baseUrl = environment === 'sandbox' ? SANDBOX_BASE_URL : LIVE_BASE_URL;
  }

  private async get<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
    return requestWithRetry<T>(
      `${this.baseUrl}${path}${buildQuery(params)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          'GoCardless-Version': GOCARDLESS_VERSION,
          Accept: 'application/json',
        },
      },
      {
        method: 'GET',
        maxAttempts: MAX_ATTEMPTS,
        createError: (_message, status, responseBody) =>
          new GoCardlessApiError(describeGoCardlessError(status, responseBody), status, responseBody),
      }
    );
  }

  /**
   * List `confirmed` payment events (the payment was collected) created at or
   * after the given timestamp, with the payments embedded via `include`.
   * GoCardless lists newest first; pass `meta.cursors.after` as `after` to
   * get the next, older page.
   */
  async listPaymentConfirmedEvents(options: {
    createdAtGte?: string;
    after?: string;
    limit: number;
  }): Promise<GoCardlessEventPage> {
    const page = await this.get<GoCardlessEventPage>('/events', {
      resource_type: 'payments',
      action: 'confirmed',
      include: 'payment',
      'created_at[gte]': options.createdAtGte,
      after: options.after,
      limit: options.limit,
    });
    return { ...page, events: page.events ?? [] };
  }

  async getPayment(id: string): Promise<GoCardlessPayment> {
    const response = await this.get<{ payments?: GoCardlessPayment }>(`/payments/${encodeURIComponent(id)}`);
    if (!response.payments) {
      throw new GoCardlessApiError(`GoCardless returned no payment for ${id}`, 200, '');
    }
    return response.payments;
  }

  async getMandate(id: string): Promise<GoCardlessMandate> {
    const response = await this.get<{ mandates?: GoCardlessMandate }>(`/mandates/${encodeURIComponent(id)}`);
    if (!response.mandates) {
      throw new GoCardlessApiError(`GoCardless returned no mandate for ${id}`, 200, '');
    }
    return response.mandates;
  }

  async getCustomer(id: string): Promise<GoCardlessCustomer> {
    const response = await this.get<{ customers?: GoCardlessCustomer }>(`/customers/${encodeURIComponent(id)}`);
    if (!response.customers) {
      throw new GoCardlessApiError(`GoCardless returned no customer for ${id}`, 200, '');
    }
    return response.customers;
  }
}
