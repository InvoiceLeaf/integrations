import { beforeEach, describe, expect, it } from 'vitest';
import { testConnection } from '../handlers/testConnection.js';
import { normalizeSubdomain } from '../papierkram/connection.js';
import { createMockContext, fetchUrl, invoiceList, jsonResponse, mockFetch } from './helpers.js';

describe('testConnection', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('verifies the token with one invoice list request', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(invoiceList([]));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.invoicesReadable).toBe(true);
    expect(result.message).toContain('verified');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const url = new URL(fetchUrl(0));
    expect(url.origin + url.pathname).toBe('https://meinefirma.papierkram.de/api/v1/income/invoices');
    expect(url.searchParams.get('page_size')).toBe('1');
  });

  it('reports a rejected token', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(jsonResponse({ type: 'error', message: 'Unauthorized' }, 401));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.invoicesReadable).toBe(false);
    expect(result.error).toContain('status 401');
    expect(result.error).toContain('Check the API token');
  });

  it('reports a missing subdomain without calling the API', async () => {
    const context = createMockContext({ subdomain: undefined });

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('subdomain');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('normalizeSubdomain', () => {
  it('accepts the bare subdomain or the account URL', () => {
    expect(normalizeSubdomain('meinefirma')).toBe('meinefirma');
    expect(normalizeSubdomain(' MeineFirma ')).toBe('meinefirma');
    expect(normalizeSubdomain('meinefirma.papierkram.de')).toBe('meinefirma');
    expect(normalizeSubdomain('https://meinefirma.papierkram.de/dashboard')).toBe('meinefirma');
  });

  it('rejects values that would point at another host', () => {
    expect(normalizeSubdomain('evil.com')).toBeUndefined();
    expect(normalizeSubdomain('evil.com#')).toBeUndefined();
    expect(normalizeSubdomain('a@b')).toBeUndefined();
    expect(normalizeSubdomain('')).toBeUndefined();
    expect(normalizeSubdomain(undefined)).toBeUndefined();
  });
});
