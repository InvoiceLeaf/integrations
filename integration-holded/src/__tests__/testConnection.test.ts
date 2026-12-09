import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testConnection } from '../handlers/testConnection.js';
import { createMockContext, fetchedUrls, holdedPage, mockFetch, problemResponse } from './helpers.js';

describe('testConnection', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('reads one invoice and one contact', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(holdedPage([{ id: 'inv1' }])).mockResolvedValueOnce(holdedPage([{ id: 'c1' }]));

    const result = await testConnection({}, context);

    expect(result.success).toBe(true);
    expect(result.message).toBe('Connected to Holded. The API key can read invoices and contacts.');
    expect(fetchedUrls()).toEqual([
      'https://api.holded.com/api/v2/invoices?approval_status=approved&sort=date&limit=1',
      'https://api.holded.com/api/v2/contacts?limit=1',
    ]);
    expect(context.credentials.getApiKey).toHaveBeenCalledWith('holded');
  });

  it('reports an invalid key', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(problemResponse(401, 'Unauthorized', 'Invalid or missing API key'));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe('Holded API request failed with status 401: Invalid or missing API key');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('names the missing contacts permission', async () => {
    const context = createMockContext();
    mockFetch
      .mockResolvedValueOnce(holdedPage([]))
      .mockResolvedValueOnce(problemResponse(403, 'Forbidden', 'Insufficient permissions.'));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      'Holded API request failed with status 403: Insufficient permissions. The API key needs the contacts:contacts.read permission.'
    );
  });

  it('names the missing invoices permission', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(problemResponse(403, 'Forbidden', 'Insufficient permissions'));

    const result = await testConnection({}, context);

    expect(result.error).toContain('The API key needs the sales:invoices.read permission.');
  });

  it('reports a missing API key', async () => {
    const context = createMockContext();
    (context.credentials.getApiKey as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('No API key stored'));

    const result = await testConnection({}, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe('Holded API key is not available: No API key stored');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
