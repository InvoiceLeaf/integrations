import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testConnection } from '../handlers/testConnection.js';
import { AUTH_HEADER, createMockContext, fetchCalls, mockFetch, organizationResponse, qontoError } from './helpers.js';

describe('testConnection', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('reads the organization with one authenticated call', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(organizationResponse());

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.organizationName).toBe('Acme GmbH');
    expect(result.bankAccounts).toBe(2);
    expect(result.message).toBe('Connected to Qonto organization Acme GmbH with 2 bank account(s).');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [{ url, init }] = fetchCalls();
    expect(url.pathname).toBe('/v2/organization');
    expect(init.headers?.Authorization).toBe(AUTH_HEADER);
    expect(context.credentials.getApiKey).toHaveBeenCalledWith('qonto');
  });

  it('reports rejected credentials clearly', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(qontoError(401, 'authorization_token_invalid', 'authorization token invalid'));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Qonto rejected the credentials (401)');
    expect(result.error).toContain('Check the login and the secret key');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('fails without calling Qonto when the login is not configured', async () => {
    const context = createMockContext({ login: '  ' });

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Qonto login is not configured');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('fails without calling Qonto when the secret key is missing', async () => {
    const context = createMockContext();
    (context.credentials.getApiKey as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('No api_key credential stored for provider qonto')
    );

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('No api_key credential stored');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('confirms the configured bank account restriction', async () => {
    const context = createMockContext({ bankAccount: 'de89 3704 0044 0532 0130 00' });
    mockFetch.mockResolvedValueOnce(organizationResponse());

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.message).toContain('1 of 2 bank account(s) selected');
  });

  it('fails when the bank account restriction matches no account', async () => {
    const context = createMockContext({ bankAccount: 'FR7616798000010000005663951' });
    mockFetch.mockResolvedValueOnce(organizationResponse());

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('No Qonto bank account matches "FR7616798000010000005663951"');
  });
});
