import { requestResponseWithRetry, requestWithRetry } from '@invoiceleaf/integration-sdk';
import { basicAuthHeader } from './base64.js';
import { asArray, isRecord } from './values.js';

export const FASTBILL_API_URL = 'https://my.fastbill.com/api/1.0/api.php';
/** FastBill returns at most 100 entries per call, whatever LIMIT says. */
const PAGE_SIZE = 100;
/** Base64 of `%PDF`, the start of every PDF file. */
const PDF_BASE64_PREFIX = 'JVBER';
/** DOCUMENT_URL is only followed to FastBill's own hosts, over HTTPS. */
const FASTBILL_URL = /^https:\/\/([a-z0-9-]+\.)*fastbill\.com(\/|$)/i;

/** Amounts arrive as JSON numbers or as text; IDs as numbers or text. */
type Value = string | number | null | undefined;

export interface FastBillInvoiceItem {
  INVOICE_ITEM_ID?: Value;
  DESCRIPTION?: string | null;
  QUANTITY?: Value;
  /** Unit price after item discount; gross when the invoice has IS_GROSS 1. */
  UNIT_PRICE?: Value;
  VAT_PERCENT?: Value;
  COMPLETE_NET?: Value;
  COMPLETE_GROSS?: Value;
  SORT_ORDER?: Value;
}

export interface FastBillVatItem {
  VAT_PERCENT?: Value;
  COMPLETE_NET?: Value;
  VAT_VALUE?: Value;
}

export interface FastBillPayment {
  PAYMENT_ID?: Value;
  /** "DD.MM.YYYY" in the accounts seen so far. */
  DATE?: string | null;
  AMOUNT?: Value;
  CURRENCY_CODE?: string | null;
  NOTE?: string | null;
  /** How it was paid, as free text (for example the bank account name). */
  TYPE?: string | null;
}

export interface FastBillInvoice {
  INVOICE_ID: string | number;
  /** outgoing, draft, or credit (a cancellation invoice). */
  TYPE?: string | null;
  /** draft, unpaid, overdue, paid or canceled. */
  STATE?: string | null;
  IS_CANCELED?: Value;
  CUSTOMER_ID?: Value;
  CURRENCY_CODE?: string | null;
  INVOICE_TITLE?: string | null;
  INVOICE_NUMBER?: Value;
  INVOICE_DATE?: string | null;
  DUE_DATE?: string | null;
  PAID_DATE?: string | null;
  /** 1 when item unit prices are gross. */
  IS_GROSS?: Value;
  SUB_TOTAL?: Value;
  VAT_TOTAL?: Value;
  TOTAL?: Value;
  ORGANIZATION?: string | null;
  FIRST_NAME?: string | null;
  LAST_NAME?: string | null;
  ADDRESS?: string | null;
  ADDRESS_2?: string | null;
  ZIPCODE?: Value;
  CITY?: string | null;
  COUNTRY_CODE?: string | null;
  VAT_ID?: string | null;
  ITEMS?: unknown;
  VAT_ITEMS?: unknown;
  PAYMENTS?: unknown;
  LASTUPDATE?: string | null;
  DOCUMENT_URL?: string | null;
}

export class FastBillApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = 'FastBillApiError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

function createFastBillError(_message: string, status: number, responseBody: string): FastBillApiError {
  let message: string;
  if (status === 401) {
    message = 'FastBill rejected the login email or API key (HTTP 401).';
  } else if (status === 403) {
    message = 'FastBill denied access (HTTP 403).';
  } else if (status === 429) {
    message = 'FastBill rate limit reached (HTTP 429). The plan allows 50 to 1000 API calls per hour.';
  } else if (status >= 200 && status < 300) {
    message = 'FastBill returned a response that is not JSON.';
  } else {
    message = `FastBill API request failed with status ${status}.`;
  }
  return new FastBillApiError(message, status, responseBody);
}

/** The texts in RESPONSE.ERRORS: a list of strings or objects, a string, or an object. */
function errorTexts(errors: unknown): string[] {
  if (errors === undefined || errors === null || errors === '') {
    return [];
  }
  return (Array.isArray(errors) ? errors : [errors])
    .map((error) => (typeof error === 'string' ? error : JSON.stringify(error)))
    .map((text) => text.trim())
    .filter((text) => text !== '' && text !== '{}');
}

/** Filter values for invoice.get; dates are YYYY-MM-DD. */
export type InvoiceFilter = Record<string, string>;

export class FastBillClient {
  private readonly authorization: string;

  constructor(loginEmail: string, apiKey: string) {
    this.authorization = basicAuthHeader(loginEmail, apiKey);
  }

  /** One API call: POST `{ SERVICE, FILTER, LIMIT, OFFSET }`, answered with `{ REQUEST, RESPONSE }`. */
  private async call(
    service: string,
    filter: InvoiceFilter,
    limit: number,
    offset: number
  ): Promise<Record<string, unknown>> {
    const envelope = await requestWithRetry<Record<string, unknown>>(
      FASTBILL_API_URL,
      {
        method: 'POST',
        headers: {
          Authorization: this.authorization,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ SERVICE: service, FILTER: filter, LIMIT: limit, OFFSET: offset }),
      },
      // Reads only: safe to repeat after a server error or a network failure.
      { method: 'POST', idempotent: true, createError: createFastBillError }
    );
    const response = isRecord(envelope) ? envelope.RESPONSE : undefined;
    if (!isRecord(response)) {
      throw new FastBillApiError(`FastBill returned no RESPONSE for ${service}.`, 200, JSON.stringify(envelope));
    }
    const errors = errorTexts(response.ERRORS);
    if (errors.length > 0) {
      throw new FastBillApiError(`FastBill reported an error for ${service}: ${errors.join('; ')}`, 200, '');
    }
    return response;
  }

  /** Whether invoices can be read (one call with LIMIT 1). */
  async checkInvoicesReadable(): Promise<void> {
    await this.call('invoice.get', { TYPE: 'outgoing' }, 1, 0);
  }

  /** Every invoice matching the filter, read in pages of 100. */
  async listInvoices(filter: InvoiceFilter): Promise<FastBillInvoice[]> {
    const invoices: FastBillInvoice[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const response = await this.call('invoice.get', filter, PAGE_SIZE, offset);
      const page = asArray<FastBillInvoice>(response.INVOICES);
      invoices.push(...page);
      if (page.length < PAGE_SIZE) {
        return invoices;
      }
    }
  }

  /**
   * The invoice PDF behind DOCUMENT_URL, base64-encoded. The URL carries its
   * own access key, so no credentials are sent with it.
   */
  async downloadDocument(documentUrl: string): Promise<string> {
    if (!FASTBILL_URL.test(documentUrl)) {
      throw new FastBillApiError('DOCUMENT_URL does not point to an HTTPS address on fastbill.com.', 0, '');
    }
    const response = await requestResponseWithRetry(
      documentUrl,
      { method: 'GET', responseType: 'base64' },
      { method: 'GET', createError: createFastBillError }
    );
    const base64 = await response.text();
    if (!base64.startsWith(PDF_BASE64_PREFIX)) {
      throw new FastBillApiError('DOCUMENT_URL returned no PDF.', response.status, '');
    }
    return base64;
  }
}
