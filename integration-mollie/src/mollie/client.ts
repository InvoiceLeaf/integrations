import { requestWithRetry } from '@invoiceleaf/integration-sdk';

const MOLLIE_API_BASE_URL = 'https://api.mollie.com/v2';
const MAX_ATTEMPTS = 3;

export interface MollieAmount {
  /** Decimal string in the currency's major unit, e.g. "123.45". */
  value: string;
  currency: string;
}

export interface MollieAddress {
  givenName?: string | null;
  familyName?: string | null;
  organizationName?: string | null;
  email?: string | null;
}

export interface MolliePaymentDetails {
  consumerName?: string | null;
  /** IBAN for bank based methods, the email address for PayPal. */
  consumerAccount?: string | null;
  cardHolder?: string | null;
}

export interface MolliePayment {
  /** Payment ID, e.g. "tr_5B8cwPMGnU". */
  id: string;
  mode?: string;
  createdAt: string;
  /** open | pending | authorized | paid | canceled | expired | failed */
  status: string;
  amount: MollieAmount;
  description?: string | null;
  method?: string | null;
  metadata?: unknown;
  details?: MolliePaymentDetails | null;
  billingAddress?: MollieAddress | null;
  paidAt?: string | null;
}

export interface MolliePaymentPage {
  payments: MolliePayment[];
  /** Value of the `from` parameter in `_links.next`, or null on the last page. */
  nextFrom: string | null;
}

interface MollieLink {
  href?: string;
}

interface MolliePaymentListResponse {
  count?: number;
  _embedded?: { payments?: MolliePayment[] | null } | null;
  _links?: { next?: MollieLink | null } | null;
}

export class MollieApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = 'MollieApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

/** Adds Mollie's error `detail` (e.g. "Missing authentication, or failed to authenticate") to the message. */
function describeError(message: string, responseBody: string): string {
  try {
    const parsed = JSON.parse(responseBody) as { detail?: unknown; title?: unknown };
    const detail = typeof parsed.detail === 'string' ? parsed.detail : parsed.title;
    if (typeof detail === 'string' && detail.trim().length > 0) {
      return `Mollie ${message}: ${detail.trim()}`;
    }
  } catch {
    // Not a JSON error body.
  }
  return `Mollie ${message}`;
}

function extractFrom(href: string | undefined): string | null {
  const match = href ? /[?&]from=([^&#]+)/.exec(href) : null;
  return match ? decodeURIComponent(match[1]!) : null;
}

export class MollieClient {
  private readonly apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  private async get<T>(path: string): Promise<T> {
    return requestWithRetry<T>(
      `${MOLLIE_API_BASE_URL}${path}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/hal+json',
        },
      },
      {
        method: 'GET',
        maxAttempts: MAX_ATTEMPTS,
        createError: (message, status, responseBody) =>
          new MollieApiError(describeError(message, responseBody), status, responseBody),
      }
    );
  }

  /**
   * List payments of the website profile the API key belongs to. Mollie
   * paginates by cursor: `from` is a payment ID and the page starts with that
   * payment; `sort` is `desc` (newest first, Mollie's default) or `asc`.
   */
  async listPayments(options: { from?: string; limit: number; sort: 'asc' | 'desc' }): Promise<MolliePaymentPage> {
    let query = `limit=${options.limit}&sort=${options.sort}`;
    if (options.from) {
      query += `&from=${encodeURIComponent(options.from)}`;
    }
    const response = await this.get<MolliePaymentListResponse>(`/payments?${query}`);
    return {
      payments: response._embedded?.payments ?? [],
      nextFrom: extractFrom(response._links?.next?.href),
    };
  }

  async getPayment(paymentId: string): Promise<MolliePayment> {
    return this.get<MolliePayment>(`/payments/${encodeURIComponent(paymentId)}`);
  }
}
