import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testConnection } from '../handlers/testConnection.js';
import { createMockContext, fakeResponse, jsonResponse, mockFetch } from './helpers.js';

describe('testConnection', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('reads one invoice page and reports the invoice count', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ invoices: { invoice: { id: '1' }, '@total': '57' } }));
    const context = createMockContext();

    const result = await testConnection({}, context);

    expect(result).toEqual({
      success: true,
      invoicesReadable: true,
      message: 'Billomat connection verified: 57 invoice(s) are readable.',
    });
    expect(context.credentials.getApiKey).toHaveBeenCalledWith('billomat');
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://mycompany.billomat.net/api/invoices?per_page=1');
    expect((init.headers as Record<string, string>)['X-BillomatApiKey']).toBe('billomat-key');
  });

  it('fails clearly when the API key is rejected', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('', 401));
    const context = createMockContext();

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.invoicesReadable).toBe(false);
    expect(result.error).toContain('Billomat rejected the API key (HTTP 401)');
  });

  it('fails without a request when the Billomat ID is missing or invalid', async () => {
    const missing = await testConnection({}, createMockContext({ billomatId: '' }));
    const invalid = await testConnection({}, createMockContext({ billomatId: 'evil.example.com' }));

    expect(missing.error).toContain('The Billomat ID is not configured');
    expect(invalid.error).toContain('is not a valid Billomat ID');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('fails when no API key is stored', async () => {
    const context = createMockContext();
    (context.credentials.getApiKey as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('No API key configured')
    );

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('No API key configured');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
