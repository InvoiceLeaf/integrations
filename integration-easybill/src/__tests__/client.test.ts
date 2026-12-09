import { beforeEach, describe, expect, it } from 'vitest';
import { EasybillApiError, EasybillClient, centsToDecimalString, isRateLimited } from '../easybill/client.js';
import { easybillList, fakeResponse, fetchedUrl, jsonResponse, mockFetch } from './helpers.js';

describe('centsToDecimalString', () => {
  it('converts integer cents to a decimal string in the major unit', () => {
    expect(centsToDecimalString(11900)).toBe('119.00');
    expect(centsToDecimalString(5)).toBe('0.05');
    expect(centsToDecimalString(0)).toBe('0.00');
    expect(centsToDecimalString(123456789)).toBe('1234567.89');
  });

  it('keeps negative amounts and sub-cent item prices', () => {
    expect(centsToDecimalString(-150)).toBe('-1.50');
    expect(centsToDecimalString(1234.5)).toBe('12.345');
    expect(centsToDecimalString(7500.0)).toBe('75.00');
  });

  it('does not leak float error into the result', () => {
    expect(centsToDecimalString(1190.0000000000002 - 1000)).toBe('1.90');
    expect(centsToDecimalString(-0.00001)).toBe('0.00');
  });

  it('rejects non-finite amounts', () => {
    expect(() => centsToDecimalString(Number.NaN)).toThrow('Invalid easybill amount');
  });
});

describe('EasybillClient', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('lists finalized invoices of an edited_at range with Bearer auth', async () => {
    mockFetch.mockResolvedValueOnce(easybillList([{ id: 1 }], { page: 2, pages: 3 }));

    const page = await new EasybillClient('key-1').listInvoices({
      editedFrom: '2026-09-01',
      editedTo: '2026-12-10',
      page: 2,
      limit: 100,
    });

    expect(page.items).toEqual([{ id: 1 }]);
    expect(fetchedUrl(0)).toBe(
      'https://api.easybill.de/rest/v1/documents?type=INVOICE&is_draft=0&edited_at=2026-09-01,2026-12-10&limit=100&page=2'
    );
    expect(mockFetch.mock.calls[0]![1]).toMatchObject({
      method: 'GET',
      headers: { Authorization: 'Bearer key-1' },
    });
  });

  it('loads the payments of many documents in chunks and pages', async () => {
    const ids = Array.from({ length: 150 }, (_, index) => index + 1);
    mockFetch
      .mockResolvedValueOnce(easybillList([{ id: 10, document_id: 1, amount: 100 }], { page: 1, pages: 2 }))
      .mockResolvedValueOnce(easybillList([{ id: 11, document_id: 2, amount: 200 }], { page: 2, pages: 2 }))
      .mockResolvedValueOnce(easybillList([{ id: 12, document_id: 150, amount: 300 }]));

    const payments = await new EasybillClient('key-1').listPayments(ids);

    expect(payments.map((payment) => payment.id)).toEqual([10, 11, 12]);
    expect(fetchedUrl(0)).toContain(`/document-payments?document_id=${ids.slice(0, 100).join(',')}&limit=1000&page=1`);
    expect(fetchedUrl(1)).toContain('&page=2');
    expect(fetchedUrl(2)).toContain(`document_id=${ids.slice(100).join(',')}&limit=1000&page=1`);
  });

  it('downloads the document PDF as base64 through the runtime fetch bridge', async () => {
    mockFetch.mockResolvedValueOnce(fakeResponse('JVBERi1mYWtl'));

    const base64 = await new EasybillClient('key-1').downloadDocumentPdf(1001);

    expect(base64).toBe('JVBERi1mYWtl');
    expect(fetchedUrl(0)).toBe('https://api.easybill.de/rest/v1/documents/1001/pdf');
    expect(mockFetch.mock.calls[0]![1]).toMatchObject({
      method: 'GET',
      responseType: 'base64',
      headers: { Authorization: 'Bearer key-1' },
    });
  });

  it('turns an error response into an EasybillApiError with easybill\'s message', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ code: 401, message: 'Wrong Authorization.' }, 401));

    const error = await new EasybillClient('bad').countInvoices().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EasybillApiError);
    expect((error as EasybillApiError).status).toBe(401);
    expect((error as EasybillApiError).message).toBe(
      'easybill API request failed with status 401: Wrong Authorization.'
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('backs off and retries a request easybill answered with 429', async () => {
    mockFetch
      .mockResolvedValueOnce(fakeResponse('', 429))
      .mockResolvedValueOnce(easybillList([], { pages: 0 }));

    const count = await new EasybillClient('key-1').countInvoices();

    expect(count).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('reports a persistent 429 as rate limited', async () => {
    mockFetch.mockResolvedValue(fakeResponse('', 429));

    const error = await new EasybillClient('key-1').countInvoices().catch((e: unknown) => e);

    expect(isRateLimited(error)).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});
