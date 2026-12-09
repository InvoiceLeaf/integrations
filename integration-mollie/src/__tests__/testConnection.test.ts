import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testConnection } from '../handlers/testConnection.js';
import { createMockContext, errorResponse, fetchedUrl, mockFetch, paymentsPage } from './helpers.js';

describe('testConnection', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('lists one payment with the API key as Bearer token', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(paymentsPage([]));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.paymentsReadable).toBe(true);
    expect(result.mode).toBe('live');
    expect(result.message).toContain('live API key');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(fetchedUrl(0)).toBe('https://api.mollie.com/v2/payments?limit=1&sort=desc');
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer live_unitTestKeyNotARealKey00000'
    );
  });

  it('reports test mode for a test_ key', async () => {
    const context = createMockContext();
    (context.credentials.getApiKey as ReturnType<typeof vi.fn>).mockResolvedValue('test_abc');
    mockFetch.mockResolvedValueOnce(paymentsPage([]));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.mode).toBe('test');
  });

  it('reports an invalid key (401) with Mollie\'s error detail and does not retry', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(errorResponse(401, 'Missing authentication, or failed to authenticate'));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.paymentsReadable).toBe(false);
    expect(result.error).toContain('status 401');
    expect(result.error).toContain('Missing authentication, or failed to authenticate');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries a 503 and succeeds', async () => {
    const context = createMockContext();
    mockFetch
      .mockResolvedValueOnce(errorResponse(503, 'Service Unavailable'))
      .mockResolvedValueOnce(paymentsPage([]));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('rejects an organization access token before calling Mollie', async () => {
    const context = createMockContext();
    (context.credentials.getApiKey as ReturnType<typeof vi.fn>).mockResolvedValue('access_abc');

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('must start with live_ or test_');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('fails with a clear error when no API key is stored', async () => {
    const context = createMockContext();
    (context.credentials.getApiKey as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('No api_key credential stored for provider mollie')
    );

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('No api_key credential stored');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
