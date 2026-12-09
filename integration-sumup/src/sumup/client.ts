import { firstFinite, requestWithRetry } from '@invoiceleaf/integration-sdk';

const BASE_URL = 'https://api.sumup.com';
const MAX_ATTEMPTS = 3;

export interface SumUpTransaction {
  id?: string;
  transaction_id?: string;
  transaction_code?: string;
  /** Total amount in the major unit, e.g. 10.1 for EUR 10.10. */
  amount?: number | string;
  currency?: string;
  /** Creation time of the transaction. */
  timestamp?: string;
  status?: string;
  type?: string;
  payment_type?: string;
  entry_mode?: string;
  card_type?: string;
  product_summary?: string;
}

export interface SumUpHistoryPage {
  items?: SumUpTransaction[];
  links?: Array<{ rel?: string; href?: string }>;
}

export interface SumUpMembership {
  resource?: { id?: string; name?: string; type?: string } | null;
}

export class SumUpApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = 'SumUpApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

/**
 * Build a readable message from a SumUp error body: RFC 9457 problem details
 * (`title`, `detail`) or the older `{ message, error_code }` shape.
 */
export function describeSumUpError(status: number, responseBody: string): string {
  let detail: string | undefined;
  try {
    const parsed = JSON.parse(responseBody) as {
      detail?: string;
      title?: string;
      message?: string;
      error_code?: string;
    };
    const text = parsed.detail ?? parsed.message ?? parsed.title;
    if (text) {
      detail = parsed.error_code ? `${text} (${parsed.error_code})` : text;
    }
  } catch {
    // Not JSON; fall back to the status only.
  }
  const prefix =
    status === 401
      ? 'SumUp rejected the API key'
      : status === 403
        ? 'The SumUp API key is not allowed to read this merchant account'
        : `SumUp API request failed with status ${status}`;
  return detail ? `${prefix}: ${detail}` : prefix;
}

/**
 * Convert a SumUp amount in the major unit (a JSON number such as 10.1) to a
 * decimal string with two decimals ("10.10"). Two decimals hold every SumUp
 * currency, including those SumUp shows without decimals (CLP, COP, HUF).
 */
export function majorAmountToDecimalString(amount: number | string | undefined): string {
  const value = firstFinite(amount);
  if (value === undefined) {
    throw new Error(`Invalid SumUp amount: ${String(amount)}`);
  }
  const cents = Math.round(Math.abs(value) * 100);
  const sign = value < 0 && cents > 0 ? '-' : '';
  return `${sign}${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

function encodeParams(params: Array<[string, string | number]>): string {
  return params.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join('&');
}

/**
 * First-page query of the transaction history: successful payments changed
 * at or after `changesSince`, oldest first.
 */
export function buildHistoryQuery(changesSince: string, limit: number): string {
  return encodeParams([
    ['changes_since', changesSince],
    ['order', 'ascending'],
    ['limit', limit],
    ['statuses[]', 'SUCCESSFUL'],
    ['types[]', 'PAYMENT'],
  ]);
}

/** Query string of the next history page, taken from the `next` link. */
export function nextPageQuery(page: SumUpHistoryPage): string | undefined {
  const href = page.links?.find((link) => link?.rel === 'next')?.href?.trim();
  if (!href) {
    return undefined;
  }
  const queryStart = href.indexOf('?');
  return queryStart >= 0 ? href.slice(queryStart + 1) : href;
}

export class SumUpClient {
  private readonly apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  private async get<T>(pathAndQuery: string): Promise<T> {
    return requestWithRetry<T>(
      `${BASE_URL}${pathAndQuery}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
        },
      },
      {
        method: 'GET',
        maxAttempts: MAX_ATTEMPTS,
        createError: (_message, status, responseBody) =>
          new SumUpApiError(describeSumUpError(status, responseBody), status, responseBody),
      }
    );
  }

  /** Merchant accounts the key's user has joined (`resource.id` is the merchant code). */
  async listMerchantMemberships(): Promise<SumUpMembership[]> {
    const response = await this.get<{ items?: SumUpMembership[] }>(
      `/v0.1/memberships?${encodeParams([
        ['kind', 'merchant'],
        ['status', 'accepted'],
        ['limit', 25],
      ])}`
    );
    return response.items ?? [];
  }

  /** One page of `GET /v2.1/merchants/{merchant_code}/transactions/history`. */
  async listTransactionHistory(merchantCode: string, query: string): Promise<SumUpHistoryPage> {
    return this.get<SumUpHistoryPage>(
      `/v2.1/merchants/${encodeURIComponent(merchantCode)}/transactions/history?${query}`
    );
  }
}
