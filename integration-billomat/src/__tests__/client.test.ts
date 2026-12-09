import { beforeEach, describe, expect, it } from 'vitest';
import { BillomatApiError, BillomatClient, normalizeBillomatId } from '../billomat/client.js';
import { asArray, subtractDecimals, toDecimalString } from '../billomat/values.js';
import { billomatList, fakeResponse, jsonResponse, mockFetch, PDF_BASE64 } from './helpers.js';

describe('normalizeBillomatId', () => {
  it('accepts the bare ID, the host name and a URL', () => {
    expect(normalizeBillomatId('mycompany')).toBe('mycompany');
    expect(normalizeBillomatId(' MyCompany.billomat.net ')).toBe('mycompany');
    expect(normalizeBillomatId('https://mycompany.billomat.net/app/dashboard')).toBe('mycompany');
  });

  it('rejects values that are not a subdomain', () => {
    expect(normalizeBillomatId('')).toBeUndefined();
    expect(normalizeBillomatId('evil.example.com')).toBeUndefined();
    expect(normalizeBillomatId('my company')).toBeUndefined();
  });
});

describe('amount values', () => {
  it('passes decimal strings through unchanged', () => {
    expect(toDecimalString('1190')).toBe('1190');
    expect(toDecimalString(' 33.6134 ')).toBe('33.6134');
    expect(toDecimalString('-40')).toBe('-40');
    expect(toDecimalString(12.5)).toBe('12.5');
  });

  it('treats empty and non-numeric values as missing', () => {
    expect(toDecimalString('')).toBeUndefined();
    expect(toDecimalString('n/a')).toBeUndefined();
    expect(toDecimalString(undefined)).toBeUndefined();
  });

  it('subtracts decimals exactly', () => {
    expect(subtractDecimals('40', '33.61')).toBe('6.39');
    expect(subtractDecimals('118.762', '99.8')).toBe('18.962');
    expect(subtractDecimals('0.3', '0.1')).toBe('0.20');
    expect(subtractDecimals('-40', '-33.61')).toBe('-6.39');
  });

  it('normalizes single objects and empty values to lists', () => {
    expect(asArray({ id: '1' })).toEqual([{ id: '1' }]);
    expect(asArray([{ id: '1' }, { id: '2' }])).toHaveLength(2);
    expect(asArray('')).toEqual([]);
    expect(asArray(undefined)).toEqual([]);
  });
});

describe('BillomatClient', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('sends the API key header and asks for JSON', async () => {
    mockFetch.mockResolvedValueOnce(billomatList('invoices', 'invoice', [], 0));
    const client = new BillomatClient('secret-key', 'mycompany');

    await client.listInvoices({ from: '2026-09-01', status: 'OPEN,OVERDUE,PAID' });

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('https://mycompany.billomat.net/api/invoices?');
    expect(url).toContain('status=OPEN%2COVERDUE%2CPAID');
    expect(url).toContain('from=2026-09-01');
    expect(url).toContain('per_page=100');
    expect((init.headers as Record<string, string>)['X-BillomatApiKey']).toBe('secret-key');
    expect((init.headers as Record<string, string>).Accept).toBe('application/json');
  });

  it('reads a single-entry list that arrives as an object', async () => {
    mockFetch.mockResolvedValueOnce(billomatList('invoices', 'invoice', [{ id: '7' }]));
    const client = new BillomatClient('key', 'mycompany');

    const invoices = await client.listInvoices({ from: '2026-09-01', status: 'OPEN' });

    expect(invoices).toEqual([{ id: '7' }]);
  });

  it('pages through lists until the total is reached', async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1) }));
    mockFetch
      .mockResolvedValueOnce(billomatList('invoices', 'invoice', firstPage, 101))
      .mockResolvedValueOnce(billomatList('invoices', 'invoice', [{ id: '101' }], 101));
    const client = new BillomatClient('key', 'mycompany');

    const invoices = await client.listInvoices({ from: '2026-09-01', status: 'OPEN' });

    expect(invoices).toHaveLength(101);
    expect(String(mockFetch.mock.calls[0]![0])).toContain('page=1');
    expect(String(mockFetch.mock.calls[1]![0])).toContain('page=2');
  });

  it('tracks the remaining rate limit from the response header', async () => {
    mockFetch.mockResolvedValueOnce(
      fakeResponse(JSON.stringify({ invoices: { '@total': '3' } }), 200, { 'X-Rate-Limit-Remaining': '42' })
    );
    const client = new BillomatClient('key', 'mycompany');

    expect(await client.countInvoices()).toBe(3);
    expect(client.rateLimitRemaining).toBe(42);
  });

  it('retries a 429 response and then succeeds', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ errors: { error: 'Maximum number of requests reached.' } }, 429))
      .mockResolvedValueOnce(billomatList('invoices', 'invoice', [], 0));
    const client = new BillomatClient('key', 'mycompany');

    expect(await client.countInvoices()).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('explains a rejected API key', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ errors: { error: 'Unauthorized' } }, 401));
    const client = new BillomatClient('wrong', 'mycompany');

    const error = await client.countInvoices().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BillomatApiError);
    expect((error as BillomatApiError).status).toBe(401);
    expect((error as Error).message).toContain('rejected the API key');
    expect((error as Error).message).toContain('Unauthorized');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('downloads the PDF as base64', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse(PDF_BASE64));
    const client = new BillomatClient('key', 'mycompany');

    expect(await client.downloadInvoicePdf('55')).toBe(PDF_BASE64);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit & { responseType?: string }];
    expect(url).toBe('https://mycompany.billomat.net/api/invoices/55/pdf?format=pdf');
    expect(init.responseType).toBe('base64');
  });

  it('rejects a PDF response that is not a PDF', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('PGh0bWw+'));
    const client = new BillomatClient('key', 'mycompany');

    await expect(client.downloadInvoicePdf('55')).rejects.toThrow('no PDF');
  });
});
