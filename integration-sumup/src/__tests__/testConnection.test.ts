import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testConnection } from '../handlers/testConnection.js';
import {
  createMockContext,
  historyPage,
  membershipsResponse,
  mockFetch,
  problemResponse,
  requestedUrl,
} from './helpers.js';

describe('testConnection', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('reads one transaction of the configured merchant account', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    mockFetch.mockResolvedValueOnce(historyPage([]));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.merchantCode).toBe('MH4H92C7');
    expect(result.message).toContain('merchant MH4H92C7 is readable');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const url = requestedUrl(0);
    expect(url.startsWith('https://api.sumup.com/v2.1/merchants/MH4H92C7/transactions/history?')).toBe(true);
    expect(url).toContain('limit=1');
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sup_sk_test_123');
    expect(context.credentials.getApiKey).toHaveBeenCalledWith('sumup');
  });

  it('finds the merchant code from the memberships when none is configured', async () => {
    const context = createMockContext();
    mockFetch
      .mockResolvedValueOnce(membershipsResponse([{ code: 'MK10CL2A', name: 'Cafe Koala' }]))
      .mockResolvedValueOnce(historyPage([]));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.merchantCode).toBe('MK10CL2A');
    const membershipsUrl = requestedUrl(0);
    expect(membershipsUrl.startsWith('https://api.sumup.com/v0.1/memberships?')).toBe(true);
    expect(membershipsUrl).toContain('kind=merchant');
    expect(membershipsUrl).toContain('status=accepted');
    expect(requestedUrl(1)).toContain('/v2.1/merchants/MK10CL2A/transactions/history?');
  });

  it('asks for the merchant code when the key can access several merchant accounts', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(
      membershipsResponse([
        { code: 'MK10CL2A', name: 'Cafe Koala' },
        { code: 'MH4H92C7', name: 'Koala Catering' },
      ])
    );

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Cafe Koala (MK10CL2A), Koala Catering (MH4H92C7)');
    expect(result.error).toContain('Enter the merchant code');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('reports a key without merchant accounts', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(membershipsResponse([]));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('has no merchant account');
  });

  it('reports a rejected API key without retrying', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    mockFetch.mockResolvedValue(problemResponse(401, 'Unauthorized', 'Unauthorized.'));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe('SumUp connection failed: SumUp rejected the API key: Unauthorized.');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('reports a missing API key without calling the API', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    (context.credentials.getApiKey as ReturnType<typeof vi.fn>).mockResolvedValue('');

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('API key is not configured');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
