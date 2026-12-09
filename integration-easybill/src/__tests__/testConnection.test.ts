import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testConnection } from '../handlers/testConnection.js';
import { createMockContext, fakeResponse, fetchedUrl, jsonResponse, mockFetch } from './helpers.js';

describe('testConnection', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('verifies the key with one cheap invoice request', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ page: 1, pages: 42, limit: 1, total: 42, items: [{ id: 1, type: 'INVOICE' }] })
    );

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.invoiceCount).toBe(42);
    expect(result.message).toContain('42 finalized invoice(s)');
    expect(context.credentials.getApiKey).toHaveBeenCalledWith('easybill');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(fetchedUrl(0)).toBe('https://api.easybill.de/rest/v1/documents?type=INVOICE&is_draft=0&limit=1');
    expect(mockFetch.mock.calls[0]![1]).toMatchObject({ headers: { Authorization: 'Bearer eb_test_key' } });
  });

  it('explains a rejected API key', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(jsonResponse({ code: 401, message: 'Wrong Authorization.' }, 401));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('easybill rejected the API key (HTTP 401)');
    expect(result.error).toContain('Profil und Einstellungen > API Key');
  });

  it('explains a reached request limit', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValue(fakeResponse('', 429));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('request limit was reached (HTTP 429)');
  });

  it('reports a missing API key without calling easybill', async () => {
    const context = createMockContext();
    (context.credentials.getApiKey as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('No credential'));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe('easybill API key is not available: No credential');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('passes other easybill errors through', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(jsonResponse({ code: 403, message: 'Forbidden' }, 403));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe('easybill connection failed: easybill API request failed with status 403: Forbidden');
  });
});
