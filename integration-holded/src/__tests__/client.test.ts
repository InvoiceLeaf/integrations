import { beforeEach, describe, expect, it } from 'vitest';
import { HoldedApiError, HoldedClient } from '../holded/client.js';
import { fakeResponse, fetchParams, holdedPage, jsonResponse, mockFetch, problemResponse } from './helpers.js';

describe('HoldedClient', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('authenticates with the API key as a bearer token', async () => {
    mockFetch.mockResolvedValueOnce(holdedPage([]));

    await new HoldedClient('key_1').listInvoices({ limit: 1 });

    const [url, init] = mockFetch.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toBe('https://api.holded.com/api/v2/invoices?approval_status=approved&sort=date&limit=1');
    expect(init.headers.Authorization).toBe('Bearer key_1');
    expect(init.headers.Accept).toBe('application/json');
  });

  it('lists approved invoices issued from a date, oldest first, with the cursor', async () => {
    mockFetch.mockResolvedValueOnce(holdedPage([], 'next-cursor'));

    const page = await new HoldedClient('key_1').listInvoices({ fromDate: '2026-09-10', limit: 100, cursor: 'abc=' });

    expect(page.has_more).toBe(true);
    expect(page.cursor).toBe('next-cursor');
    const params = fetchParams(0);
    expect(params.get('approval_status')).toBe('approved');
    expect(params.get('start_date')).toBe('2026-09-10');
    expect(params.get('sort')).toBe('date');
    expect(params.get('limit')).toBe('100');
    expect(params.get('cursor')).toBe('abc=');
  });

  it('reads an invoice and a contact by id', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ id: 'inv1', payments_detail: [] }))
      .mockResolvedValueOnce(jsonResponse({ id: 'c1', name: 'Acme SL' }));
    const client = new HoldedClient('key_1');

    await client.getInvoice('inv1');
    await client.getContact('c1');

    expect(String(mockFetch.mock.calls[0]![0])).toBe('https://api.holded.com/api/v2/invoices/inv1');
    expect(String(mockFetch.mock.calls[1]![0])).toBe('https://api.holded.com/api/v2/contacts/c1');
  });

  it('fails without retrying on 401 and reports the problem detail', async () => {
    mockFetch.mockResolvedValue(problemResponse(401, 'Unauthorized', 'Invalid or missing API key'));

    const error = await new HoldedClient('bad').listInvoices({ limit: 1 }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HoldedApiError);
    expect((error as HoldedApiError).status).toBe(401);
    expect((error as Error).message).toBe('Holded API request failed with status 401: Invalid or missing API key');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('falls back to the problem title and to the bare status', async () => {
    mockFetch
      .mockResolvedValueOnce(problemResponse(404, 'Not Found'))
      .mockResolvedValueOnce(fakeResponse('<html>Bad gateway</html>', 400));
    const client = new HoldedClient('key_1');

    await expect(client.getContact('gone')).rejects.toThrow('Holded API request failed with status 404: Not Found');
    await expect(client.getContact('x')).rejects.toThrow(/^Holded API request failed with status 400$/);
  });

  it('retries a 429 and then succeeds', async () => {
    mockFetch
      .mockResolvedValueOnce(problemResponse(429, 'Rate limit exceeded', 'You have reached the per-minute limit (60).'))
      .mockResolvedValueOnce(holdedPage([{ id: 'inv1' }]));

    const page = await new HoldedClient('key_1').listInvoices({ limit: 1 });

    expect(page.items).toEqual([{ id: 'inv1' }]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('downloads the invoice PDF as base64', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('JVBERi0xLjcKaG9sZGVk'));

    const pdf = await new HoldedClient('key_1').downloadInvoicePdf('inv1');

    expect(pdf).toBe('JVBERi0xLjcKaG9sZGVk');
    const [url, init] = mockFetch.mock.calls[0] as [string, { responseType?: string; headers: Record<string, string> }];
    expect(url).toBe('https://api.holded.com/api/v2/invoices/inv1/pdf');
    expect(init.responseType).toBe('base64');
    expect(init.headers.Accept).toBe('application/pdf');
  });

  it('rejects a download that is not a PDF', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('eyJlcnJvciI6MX0='));

    await expect(new HoldedClient('key_1').downloadInvoicePdf('inv1')).rejects.toThrow('Holded did not return a PDF file');
  });

  it('refuses requests once its budget is spent', async () => {
    mockFetch.mockResolvedValue(holdedPage([]));
    const client = new HoldedClient('key_1', 2);

    await client.listInvoices({ limit: 1 });
    await client.listContacts(1);

    expect(client.requestsLeft).toBe(0);
    await expect(client.getInvoice('inv1')).rejects.toThrow('Holded request budget for this run is spent');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
