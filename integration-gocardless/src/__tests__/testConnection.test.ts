import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testConnection } from '../handlers/testConnection.js';
import { createMockContext, errorResponse, eventsPage, jsonResponse, mockFetch, requestedUrl } from './helpers.js';

describe('testConnection', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('reads one payment event from the live API with the version header', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(eventsPage([], []));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.environment).toBe('live');
    expect(result.message).toContain('verified (live)');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const url = requestedUrl(0);
    expect(url.startsWith('https://api.gocardless.com/events?')).toBe(true);
    expect(url).toContain('resource_type=payments');
    expect(url).toContain('action=confirmed');
    expect(url).toContain('limit=1');
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer live_test_token');
    expect(headers['GoCardless-Version']).toBe('2015-07-06');
    expect(context.credentials.getApiKey).toHaveBeenCalledWith('gocardless');
  });

  it('uses the sandbox base URL when configured', async () => {
    const context = createMockContext({ environment: 'sandbox' });
    mockFetch.mockResolvedValueOnce(eventsPage([], []));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.environment).toBe('sandbox');
    expect(requestedUrl(0).startsWith('https://api-sandbox.gocardless.com/events?')).toBe(true);
  });

  it('reports a rejected token without retrying', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValue(errorResponse(401, 'Access token not active', 'access_token_not_active'));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('GoCardless rejected the access token');
    expect(result.error).toContain('access_token_not_active');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('reports a missing access token without calling the API', async () => {
    const context = createMockContext();
    (context.credentials.getApiKey as ReturnType<typeof vi.fn>).mockResolvedValue('  ');

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('access token is not configured');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('reports a non-JSON server error by status', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValue(jsonResponse('bad gateway', 502));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('status 502');
    // GET requests are retried on 5xx (3 attempts).
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});
