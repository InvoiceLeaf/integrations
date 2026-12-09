import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testConnection } from '../handlers/testConnection.js';
import { createMockContext, fakeResponse, jsonResponse, mockFetch } from './helpers.js';

describe('testConnection', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('reads one invoice with the login email and API key', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ RESPONSE: { INVOICES: [{ INVOICE_ID: '1' }] } }));
    const context = createMockContext();

    const result = await testConnection({}, context);

    expect(result).toEqual({
      success: true,
      invoicesReadable: true,
      message: 'FastBill connection verified: invoices are readable.',
    });
    expect(context.credentials.getApiKey).toHaveBeenCalledWith('fastbill');
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Basic b3duZXJAZXhhbXBsZS5jb206ZmFzdGJpbGwta2V5'
    );
    expect(JSON.parse(init.body as string)).toEqual({
      SERVICE: 'invoice.get',
      FILTER: { TYPE: 'outgoing' },
      LIMIT: 1,
      OFFSET: 0,
    });
  });

  it('fails clearly when FastBill rejects the credentials', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('', 401));
    const context = createMockContext();

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.invoicesReadable).toBe(false);
    expect(result.error).toBe(
      'Could not read invoices from FastBill: FastBill rejected the login email or API key (HTTP 401).'
    );
  });

  it('fails without a request when the login email is missing', async () => {
    const result = await testConnection({}, createMockContext({ loginEmail: ' ' }));

    expect(result.error).toContain('The FastBill login email is not configured');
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
