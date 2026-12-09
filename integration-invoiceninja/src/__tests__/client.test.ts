import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_INVOICE_NINJA_URL, InvoiceNinjaApiError, InvoiceNinjaClient, normalizeBaseUrl } from '../invoiceninja/client.js';
import { fakeResponse, fetchParams, jsonResponse, mockFetch, ninjaList } from './helpers.js';

describe('normalizeBaseUrl', () => {
  it('defaults to the hosted service', () => {
    expect(normalizeBaseUrl(undefined)).toBe(DEFAULT_INVOICE_NINJA_URL);
    expect(normalizeBaseUrl('   ')).toBe('https://invoicing.co');
  });

  it('accepts an HTTPS origin and normalizes it', () => {
    expect(normalizeBaseUrl('https://Invoicing.Example.com/')).toBe('https://invoicing.example.com');
    expect(normalizeBaseUrl(' https://ninja.example.co.uk ')).toBe('https://ninja.example.co.uk');
    expect(normalizeBaseUrl('https://ninja.example.com:8443')).toBe('https://ninja.example.com:8443');
    expect(normalizeBaseUrl('https://ninja.example.com:443')).toBe('https://ninja.example.com');
  });

  it.each([
    'http://ninja.example.com',
    'ftp://ninja.example.com',
    'ninja.example.com',
    'https://ninja.example.com/api/v1',
    'https://ninja.example.com/#/dashboard',
    'https://ninja.example.com?x=1',
    'https://user:pass@ninja.example.com',
    'https://evil.example@ninja.example.com',
    'https://ninja.example.com\\@evil.example',
    'https://localhost',
    'https://ninja.example.com:0',
    'https://ninja.example.com:70000',
    'https://-bad-.example.com',
    'https://ninja..example.com',
    'https://ninja.example.com./',
    'https://ninja example.com',
    'https://[::1]',
  ])('rejects %s', (value) => {
    expect(() => normalizeBaseUrl(value)).toThrow(/HTTPS address without a path/);
  });
});

describe('InvoiceNinjaClient', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('sends the token and the XMLHttpRequest header the API requires', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ company_name: 'Acme', user_name: 'Jo' }));

    const ping = await new InvoiceNinjaClient('tok_1', 'https://ninja.example.com').ping();

    expect(ping.company_name).toBe('Acme');
    const [url, init] = mockFetch.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toBe('https://ninja.example.com/api/v1/ping');
    expect(init.headers['X-API-TOKEN']).toBe('tok_1');
    expect(init.headers['X-Requested-With']).toBe('XMLHttpRequest');
    expect(init.headers.Accept).toBe('application/json');
  });

  it('lists active sent and paid invoices changed since a timestamp, oldest change first', async () => {
    mockFetch.mockResolvedValueOnce(ninjaList([]));

    await new InvoiceNinjaClient('tok_1', 'https://invoicing.co').listInvoices({
      updatedSince: 1_765_000_000,
      page: 2,
      perPage: 50,
    });

    expect(String(mockFetch.mock.calls[0]![0])).toMatch(/^https:\/\/invoicing\.co\/api\/v1\/invoices\?/);
    const params = fetchParams(0);
    expect(params.get('include')).toBe('client,payments');
    expect(params.get('status')).toBe('active');
    expect(params.get('client_status')).toBe('paid,unpaid');
    expect(params.get('updated_at')).toBe('1765000000');
    expect(params.get('sort')).toBe('updated_at|asc');
    expect(params.get('per_page')).toBe('50');
    expect(params.get('page')).toBe('2');
  });

  it('fails without retrying on 401 and reports the API message', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ message: 'Invalid token' }, 401));

    const error = await new InvoiceNinjaClient('bad', 'https://invoicing.co').ping().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvoiceNinjaApiError);
    expect((error as InvoiceNinjaApiError).status).toBe(401);
    expect((error as Error).message).toBe('Invoice Ninja API request failed with status 401: Invalid token');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries a 429 and then succeeds', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ message: 'Too Many Attempts.' }, 429))
      .mockResolvedValueOnce(jsonResponse({ company_name: 'Acme' }));

    const ping = await new InvoiceNinjaClient('tok_1', 'https://invoicing.co').ping();

    expect(ping.company_name).toBe('Acme');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('downloads the invoice PDF as base64', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('JVBERi0xLjQKZmFrZQ=='));

    const pdf = await new InvoiceNinjaClient('tok_1', 'https://invoicing.co').downloadInvoicePdf('Inv1');

    expect(pdf).toBe('JVBERi0xLjQKZmFrZQ==');
    const [url, init] = mockFetch.mock.calls[0] as [string, { responseType?: string; headers: Record<string, string> }];
    expect(url).toBe('https://invoicing.co/api/v1/invoices/Inv1/download');
    expect(init.responseType).toBe('base64');
    expect(init.headers['X-API-TOKEN']).toBe('tok_1');
  });

  it('rejects a download that is not a PDF', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('PGh0bWw+'));

    await expect(
      new InvoiceNinjaClient('tok_1', 'https://invoicing.co').downloadInvoicePdf('Inv1')
    ).rejects.toThrow('Invoice Ninja did not return a PDF file');
  });
});
