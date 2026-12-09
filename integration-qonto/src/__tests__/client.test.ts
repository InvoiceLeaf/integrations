import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QontoApiError, QontoClient } from '../qonto/client.js';
import {
  AUTH_HEADER,
  LOGIN,
  SECRET_KEY,
  fakeResponse,
  fetchCalls,
  jsonResponse,
  listPage,
  mockFetch,
  organizationResponse,
  qontoError,
  signedUrl,
} from './helpers.js';

describe('QontoClient', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the API key as "login:secret-key" with no scheme and no Base64', async () => {
    mockFetch.mockResolvedValueOnce(organizationResponse());
    const client = new QontoClient(LOGIN, SECRET_KEY);

    const organization = await client.getOrganization();

    expect(organization.name).toBe('Acme GmbH');
    const [{ url, init }] = fetchCalls();
    expect(url.toString()).toBe('https://thirdparty.qonto.com/v2/organization');
    expect(init.method).toBe('GET');
    expect(init.headers?.Authorization).toBe(AUTH_HEADER);
    expect(init.headers?.Authorization).toBe('acme-gmbh-1234:secret-key-123');
  });

  it('builds the transaction query Qonto documents for syncing attachments', async () => {
    mockFetch.mockResolvedValueOnce(listPage('transactions', []));
    const client = new QontoClient(LOGIN, SECRET_KEY);

    await client.listTransactionsWithAttachments('acc-main', {
      updatedAtFrom: '2026-12-01T10:00:00.000Z',
      updatedAtTo: '2026-12-09T10:00:00.000Z',
      page: 2,
      perPage: 25,
    });

    const rawUrl = mockFetch.mock.calls[0]![0] as string;
    expect(rawUrl).toBe(
      'https://thirdparty.qonto.com/v2/transactions?bank_account_id=acc-main&status[]=completed' +
        '&with_attachments=true&includes[]=attachments&updated_at_from=2026-12-01T10%3A00%3A00.000Z' +
        '&updated_at_to=2026-12-09T10%3A00%3A00.000Z&sort_by=updated_at%3Aasc&per_page=25&page=2'
    );
  });

  it('percent-encodes timestamps with a UTC offset in the supplier invoice query', async () => {
    mockFetch.mockResolvedValueOnce(listPage('supplier_invoices', []));
    const client = new QontoClient(LOGIN, SECRET_KEY);

    await client.listSupplierInvoices({
      updatedAtFrom: '2026-12-01T10:00:00+02:00',
      updatedAtTo: '2026-12-09T10:00:00.000Z',
      page: 1,
      perPage: 25,
    });

    const rawUrl = mockFetch.mock.calls[0]![0] as string;
    expect(rawUrl).toContain('filter[updated_at_from]=2026-12-01T10%3A00%3A00%2B02%3A00');
    expect(rawUrl).toContain('filter[updated_at_to]=2026-12-09T10%3A00%3A00.000Z');
    expect(rawUrl).toContain('sort_by=updated_at%3Aasc');
  });

  it('waits at least one second before retrying a 429, as Qonto sends no Retry-After', async () => {
    vi.useFakeTimers();
    mockFetch
      .mockResolvedValueOnce(qontoError(429, 'too_many_requests', 'Too many requests for this organization. Retry later.'))
      .mockResolvedValueOnce(organizationResponse());
    const client = new QontoClient(LOGIN, SECRET_KEY);

    const promise = client.getOrganization();
    await vi.advanceTimersByTimeAsync(999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    const organization = await promise;

    expect(organization.id).toBe('org-1');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('gives up after four attempts on a persistent 429', async () => {
    vi.useFakeTimers();
    mockFetch.mockResolvedValue(qontoError(429, 'too_many_requests', 'Too many requests for this organization. Retry later.'));
    const client = new QontoClient(LOGIN, SECRET_KEY);

    const assertion = expect(client.getOrganization()).rejects.toThrow(/rate limit reached.*Too many requests/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('retries the bridge network error (status 0) and server errors', async () => {
    vi.useFakeTimers();
    mockFetch
      .mockResolvedValueOnce(fakeResponse('Fetch failed', 0))
      .mockResolvedValueOnce(jsonResponse({}, 503))
      .mockResolvedValueOnce(organizationResponse());
    const client = new QontoClient(LOGIN, SECRET_KEY);

    const promise = client.getOrganization();
    await vi.runAllTimersAsync();

    await expect(promise).resolves.toMatchObject({ id: 'org-1' });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('does not retry a 401 and points at the login and secret key', async () => {
    mockFetch.mockResolvedValue(qontoError(401, 'authorization_token_invalid', 'authorization token invalid'));
    const client = new QontoClient(LOGIN, SECRET_KEY);

    const error = await client.getOrganization().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(QontoApiError);
    expect((error as QontoApiError).status).toBe(401);
    expect((error as Error).message).toBe(
      'Qonto rejected the credentials (401): authorization token invalid. Check the login and the secret key.'
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('downloads attachment files in base64 mode without any headers', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('JVBERi0xLjQK'));
    const client = new QontoClient(LOGIN, SECRET_KEY);

    const base64 = await client.downloadFile(signedUrl('receipt.pdf'));

    expect(base64).toBe('JVBERi0xLjQK');
    const [{ url, init }] = fetchCalls();
    expect(url.hostname).toBe('qonto-attachments.s3.eu-central-1.amazonaws.com');
    expect(init).toEqual({ method: 'GET', responseType: 'base64' });
  });

  it('refuses to download from a non-https URL', async () => {
    const client = new QontoClient(LOGIN, SECRET_KEY);

    await expect(client.downloadFile('http://example.com/receipt.pdf')).rejects.toThrow('not an https URL');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('reports an expired download URL without retrying', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('PEVycm9yPg==', 403));
    const client = new QontoClient(LOGIN, SECRET_KEY);

    await expect(client.downloadFile(signedUrl('receipt.pdf'))).rejects.toThrow('download failed with status 403');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
