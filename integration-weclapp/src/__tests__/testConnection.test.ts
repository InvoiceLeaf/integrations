import { beforeEach, describe, expect, it } from 'vitest';
import { testConnection } from '../handlers/testConnection.js';
import { normalizeTenant } from '../weclapp/connection.js';
import { createMockContext, fetchUrl, jsonResponse, mockFetch, weclappList } from './helpers.js';

describe('testConnection', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('verifies that sales invoices and open items are readable', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(weclappList([{ id: '1' }])).mockResolvedValueOnce(weclappList([]));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.invoicesReadable).toBe(true);
    expect(result.openItemsReadable).toBe(true);
    expect(result.message).toContain('verified');
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const invoiceUrl = new URL(fetchUrl(0));
    expect(invoiceUrl.origin + invoiceUrl.pathname).toBe('https://meinefirma.weclapp.com/webapp/api/v2/salesInvoice');
    expect(invoiceUrl.searchParams.get('pageSize')).toBe('1');
    expect(invoiceUrl.searchParams.get('properties')).toBe('id');
    expect(new URL(fetchUrl(1)).pathname).toBe('/webapp/api/v2/salesOpenItem');
    expect((mockFetch.mock.calls[0]![1] as { headers: Record<string, string> }).headers.AuthenticationToken).toBe(
      'wc-token-123'
    );
  });

  it('reports a rejected token without probing further', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(jsonResponse({ title: 'unauthorized', status: 401 }, 401));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.invoicesReadable).toBe(false);
    expect(result.openItemsReadable).toBe(false);
    expect(result.error).toContain('status 401: unauthorized');
    expect(result.error).toContain('Check the API token and the tenant name');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('reports missing permission for open items', async () => {
    const context = createMockContext();
    mockFetch
      .mockResolvedValueOnce(weclappList([]))
      .mockResolvedValueOnce(jsonResponse({ title: 'forbidden', detail: 'missing permission', status: 403 }, 403));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.invoicesReadable).toBe(true);
    expect(result.openItemsReadable).toBe(false);
    expect(result.error).toContain('Open items: weclapp API request failed with status 403: forbidden - missing permission.');
  });

  it('reports a missing tenant without calling the API', async () => {
    const context = createMockContext({ tenant: '' });

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('tenant');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('normalizeTenant', () => {
  it('accepts the bare tenant or the weclapp URL', () => {
    expect(normalizeTenant('meinefirma')).toBe('meinefirma');
    expect(normalizeTenant(' MeineFirma ')).toBe('meinefirma');
    expect(normalizeTenant('meinefirma.weclapp.com')).toBe('meinefirma');
    expect(normalizeTenant('https://meinefirma.weclapp.com/webapp/view/')).toBe('meinefirma');
  });

  it('rejects values that would point at another host', () => {
    expect(normalizeTenant('evil.com')).toBeUndefined();
    expect(normalizeTenant('meinefirma.weclapp.com.evil.com')).toBeUndefined();
    expect(normalizeTenant('a@b')).toBeUndefined();
    expect(normalizeTenant('a?b')).toBeUndefined();
    expect(normalizeTenant('')).toBeUndefined();
    expect(normalizeTenant(undefined)).toBeUndefined();
  });
});
