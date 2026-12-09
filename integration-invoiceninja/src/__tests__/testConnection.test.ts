import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testConnection } from '../handlers/testConnection.js';
import { createMockContext, jsonResponse, mockFetch } from './helpers.js';

describe('testConnection', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('pings the hosted service and names the company', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(jsonResponse({ company_name: 'Acme GmbH', user_name: 'Jo' }));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.companyName).toBe('Acme GmbH');
    expect(result.message).toBe('Connected to the Invoice Ninja company "Acme GmbH" at https://invoicing.co.');
    expect(String(mockFetch.mock.calls[0]![0])).toBe('https://invoicing.co/api/v1/ping');
    expect(context.credentials.getApiKey).toHaveBeenCalledWith('invoiceninja');
  });

  it('uses a self-hosted address', async () => {
    const context = createMockContext({ baseUrl: 'https://ninja.example.com/' });
    mockFetch.mockResolvedValueOnce(jsonResponse({ company_name: 'Acme' }));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(String(mockFetch.mock.calls[0]![0])).toBe('https://ninja.example.com/api/v1/ping');
  });

  it('reports a rejected token with the Invoice Ninja message', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: 'Invalid token' }, 403));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe('Invoice Ninja API request failed with status 403: Invalid token');
  });

  it('explains a hosted free plan without API access', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ message: 'Feature not available with free / unpaid account.', errors: {} }, 403)
    );

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Feature not available with free / unpaid account.');
  });

  it('rejects an invalid address without calling it', async () => {
    const context = createMockContext({ baseUrl: 'http://ninja.internal/admin' });

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('HTTPS address without a path');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('reports a missing API token', async () => {
    const context = createMockContext();
    (context.credentials.getApiKey as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('No API key stored')
    );

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe('Invoice Ninja API token is not available: No API key stored');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
