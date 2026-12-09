import { beforeEach, describe, expect, it } from 'vitest';
import { FASTBILL_API_URL, FastBillApiError, FastBillClient } from '../fastbill/client.js';
import { addDecimals, asArray, subtractDecimals, toDecimalString, toFastBillDate, toText } from '../fastbill/values.js';
import { fakeResponse, jsonResponse, mockFetch, PDF_BASE64 } from './helpers.js';

function invoicesResponse(invoices: unknown[]): object {
  return jsonResponse({ REQUEST: { SERVICE: 'invoice.get' }, RESPONSE: { INVOICES: invoices } });
}

describe('values', () => {
  it('reads amounts sent as numbers or text without losing precision', () => {
    expect(toDecimalString(1190)).toBe('1190');
    expect(toDecimalString(33.61)).toBe('33.61');
    expect(toDecimalString('119.00')).toBe('119.00');
    expect(toDecimalString('')).toBeUndefined();
    expect(toDecimalString(null)).toBeUndefined();
  });

  it('adds and subtracts decimals exactly', () => {
    expect(addDecimals('0.1', '0.2')).toBe('0.30');
    expect(subtractDecimals('1190', '500.5')).toBe('689.50');
    expect(subtractDecimals('100', '0')).toBe('100.00');
  });

  it('reads FastBill dates in both formats and treats 0000-00-00 as empty', () => {
    expect(toFastBillDate('2026-11-03')).toBe('2026-11-03');
    expect(toFastBillDate('2026-11-03 14:22:10')).toBe('2026-11-03');
    expect(toFastBillDate('19.02.2026')).toBe('2026-02-19');
    expect(toFastBillDate('0000-00-00 00:00:00')).toBeUndefined();
    expect(toFastBillDate('')).toBeUndefined();
    expect(toFastBillDate(null)).toBeUndefined();
  });

  it('reads IDs sent as numbers or text and lists of any shape', () => {
    expect(toText(4711)).toBe('4711');
    expect(toText(' 4711 ')).toBe('4711');
    expect(toText('')).toBeUndefined();
    expect(asArray({ PAYMENT_ID: '1' })).toEqual([{ PAYMENT_ID: '1' }]);
    expect(asArray(null)).toEqual([]);
    expect(asArray([])).toEqual([]);
  });
});

describe('FastBillClient', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('posts a JSON request with Basic auth to the API endpoint', async () => {
    mockFetch.mockResolvedValueOnce(invoicesResponse([{ INVOICE_ID: '1' }]));
    const client = new FastBillClient('owner@example.com', 'fastbill-key');

    const invoices = await client.listInvoices({ TYPE: 'outgoing', START_DATE: '2026-11-01' });

    expect(invoices).toEqual([{ INVOICE_ID: '1' }]);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(FASTBILL_API_URL);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: 'Basic b3duZXJAZXhhbXBsZS5jb206ZmFzdGJpbGwta2V5',
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });
    expect(JSON.parse(init.body as string)).toEqual({
      SERVICE: 'invoice.get',
      FILTER: { TYPE: 'outgoing', START_DATE: '2026-11-01' },
      LIMIT: 100,
      OFFSET: 0,
    });
  });

  it('pages with OFFSET until a page has fewer than 100 invoices', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ INVOICE_ID: String(i) }));
    mockFetch
      .mockResolvedValueOnce(invoicesResponse(fullPage))
      .mockResolvedValueOnce(invoicesResponse([{ INVOICE_ID: '100' }]));
    const client = new FastBillClient('owner@example.com', 'key');

    const invoices = await client.listInvoices({ TYPE: 'outgoing' });

    expect(invoices).toHaveLength(101);
    const offsets = mockFetch.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).OFFSET);
    expect(offsets).toEqual([0, 100]);
  });

  it('reads a missing invoice list as empty', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ RESPONSE: {} }));
    const client = new FastBillClient('owner@example.com', 'key');

    expect(await client.listInvoices({ TYPE: 'outgoing' })).toEqual([]);
  });

  it('turns RESPONSE.ERRORS into an error', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ RESPONSE: { ERRORS: ['Unauthorized access'] } }));
    const client = new FastBillClient('owner@example.com', 'key');

    await expect(client.checkInvoicesReadable()).rejects.toThrow(
      'FastBill reported an error for invoice.get: Unauthorized access'
    );
  });

  it('explains HTTP 401 and does not retry it', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('', 401));
    const client = new FastBillClient('owner@example.com', 'wrong');

    const error = await client.checkInvoicesReadable().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FastBillApiError);
    expect((error as Error).message).toBe('FastBill rejected the login email or API key (HTTP 401).');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries a 429 response', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('', 429)).mockResolvedValueOnce(invoicesResponse([]));
    const client = new FastBillClient('owner@example.com', 'key');

    await expect(client.checkInvoicesReadable()).resolves.toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('reports a response that is not JSON', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('<html>Login</html>'));
    const client = new FastBillClient('owner@example.com', 'key');

    await expect(client.checkInvoicesReadable()).rejects.toThrow('FastBill returned a response that is not JSON.');
  });

  it('downloads the document URL as base64 without credentials', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse(PDF_BASE64));
    const client = new FastBillClient('owner@example.com', 'key');

    const pdf = await client.downloadDocument('https://my.fastbill.com/download/abc123.pdf');

    expect(pdf).toBe(PDF_BASE64);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit & { responseType?: string }];
    expect(url).toBe('https://my.fastbill.com/download/abc123.pdf');
    expect(init.responseType).toBe('base64');
    expect(init.headers).toBeUndefined();
  });

  it('does not follow document URLs outside fastbill.com', async () => {
    const client = new FastBillClient('owner@example.com', 'key');

    await expect(client.downloadDocument('https://evil.example.com/x.pdf')).rejects.toThrow('fastbill.com');
    await expect(client.downloadDocument('http://my.fastbill.com/x.pdf')).rejects.toThrow('fastbill.com');
    await expect(client.downloadDocument('https://fastbill.com.evil.example/x.pdf')).rejects.toThrow('fastbill.com');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects a document that is not a PDF', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse(''));
    const client = new FastBillClient('owner@example.com', 'key');

    await expect(client.downloadDocument('https://my.fastbill.com/download/abc.pdf')).rejects.toThrow('no PDF');
  });
});
