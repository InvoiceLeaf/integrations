import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MappingRecord, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { pullQontoReceipts } from '../handlers/pullQontoReceipts.js';
import {
  ACCOUNT_MAIN,
  API,
  AUTH_HEADER,
  apiCalls,
  attachment,
  createMockContext,
  fetchCalls,
  fileBody,
  jsonResponse,
  listPage,
  mockFetch,
  organizationResponse,
  qontoError,
  routeFetch,
  transaction,
} from './helpers.js';

const SCHEDULE_INPUT = { scheduledTime: '2026-12-09T10:15:00Z' } as unknown as ScheduleInput;
const S3_HOST = 'qonto-attachments.s3.eu-central-1.amazonaws.com';

type Pages = Record<string, (url: URL) => object>;

/** Route the organization, per-account transaction listings and signed-URL downloads. */
function routeQonto(transactionsByAccount: Pages, extra: (url: URL) => object | undefined = () => undefined): void {
  routeFetch((url) => {
    if (url.hostname === S3_HOST) {
      return fileBody(url.pathname.slice(1));
    }
    if (url.origin === API && url.pathname === '/v2/organization') {
      return organizationResponse();
    }
    if (url.origin === API && url.pathname === '/v2/transactions') {
      const account = url.searchParams.get('bank_account_id') ?? '';
      const handler = transactionsByAccount[account];
      return handler ? handler(url) : listPage('transactions', []);
    }
    return extra(url);
  });
}

function stateKey(accountId: string): string {
  return `qonto:transactionsUpdatedAt:${accountId}`;
}

describe('pullQontoReceipts', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('imports the receipts attached to transactions of every bank account', async () => {
    const context = createMockContext();
    routeQonto({
      'acc-main': () =>
        listPage('transactions', [transaction('tx-1', '2026-12-01T10:00:00.000Z', [attachment('att-1')])]),
      'acc-tax': () =>
        listPage('transactions', [
          transaction(
            'tx-2',
            '2026-12-02T09:00:00.000Z',
            [attachment('att-2', { file_name: 'scan.png', file_content_type: 'image/png', url: 'https://qonto-attachments.s3.eu-central-1.amazonaws.com/scan.png?sig=1' })],
            {
              side: 'credit',
              amount: 1250.5,
              amount_cents: 125050,
              clean_counterparty_name: null,
              label: 'Client SARL',
              settled_at: '2026-12-02T08:00:00.000Z',
              bank_account_id: 'acc-tax',
            }
          ),
        ]),
    });

    const result = await pullQontoReceipts(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(2);
    expect(result.processed).toBe(2);
    expect(result.checkpointUpdated).toBe(true);
    expect(context.data.importDocument).toHaveBeenNthCalledWith(1, {
      fileName: 'att-1.pdf',
      contentType: 'application/pdf',
      contentBase64: 'BASE64:att-1.pdf',
      source: 'qonto',
      description: 'Qonto transaction: Le Petit Bistro, -16.00 EUR, 2026-11-30',
      externalRef: 'qonto:attachment:att-1',
    });
    expect(context.data.importDocument).toHaveBeenNthCalledWith(2, {
      fileName: 'scan.png',
      contentType: 'image/png',
      contentBase64: 'BASE64:scan.png',
      source: 'qonto',
      description: 'Qonto transaction: Client SARL, 1250.50 EUR, 2026-12-02',
      externalRef: 'qonto:attachment:att-2',
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        system: 'qonto',
        entity: 'attachment',
        localId: 'imported-doc-1',
        externalId: 'att-1',
        metadata: expect.objectContaining({ qontoSource: 'transaction', transactionId: 'tx-1', bankAccountId: 'acc-main' }),
      })
    );
    expect(context.payments.create).not.toHaveBeenCalled();

    const listings = apiCalls('/v2/transactions');
    expect(listings.map((call) => call.url.searchParams.get('bank_account_id'))).toEqual(['acc-main', 'acc-tax']);
    for (const { url, init } of listings) {
      expect(init.headers?.Authorization).toBe(AUTH_HEADER);
      expect(url.searchParams.getAll('status[]')).toEqual(['completed']);
      expect(url.searchParams.get('with_attachments')).toBe('true');
      expect(url.searchParams.getAll('includes[]')).toEqual(['attachments']);
      expect(url.searchParams.get('sort_by')).toBe('updated_at:asc');
      expect(url.searchParams.get('updated_at_to')).toBe(result.startedAt);
      expect(url.searchParams.get('page')).toBe('1');
    }
    expect(context.state.set).toHaveBeenCalledWith(stateKey('acc-main'), { updatedAtFrom: '2026-12-01T10:00:00.000Z' });
    expect(context.state.set).toHaveBeenCalledWith(stateKey('acc-tax'), { updatedAtFrom: '2026-12-02T09:00:00.000Z' });
  });

  it('downloads files from the signed URL in base64 mode without the Qonto Authorization header', async () => {
    const context = createMockContext();
    routeQonto({
      'acc-main': () =>
        listPage('transactions', [transaction('tx-1', '2026-12-01T10:00:00.000Z', [attachment('att-1')])]),
    });

    await pullQontoReceipts(SCHEDULE_INPUT, context);

    const downloads = fetchCalls().filter((call) => call.url.hostname === S3_HOST);
    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.init).toEqual({ method: 'GET', responseType: 'base64' });
    expect(downloads[0]!.init.headers).toBeUndefined();
    for (const call of fetchCalls().filter((c) => c.url.origin === API)) {
      expect(call.init.responseType).toBeUndefined();
    }
  });

  it('imports nothing for transactions without attachments', async () => {
    const context = createMockContext();
    routeQonto({
      'acc-main': () =>
        listPage('transactions', [
          transaction('tx-1', '2026-12-01T10:00:00.000Z', [], { attachment_ids: [], attachments: [] }),
        ]),
    });

    const result = await pullQontoReceipts(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.processed).toBe(1);
    expect(result.imported).toBe(0);
    expect(context.data.importDocument).not.toHaveBeenCalled();
    expect(fetchCalls().some((call) => call.url.hostname === S3_HOST)).toBe(false);
  });

  it('skips files that are not PDF, JPEG or PNG without downloading them', async () => {
    const context = createMockContext();
    routeQonto({
      'acc-main': () =>
        listPage('transactions', [
          transaction('tx-1', '2026-12-01T10:00:00.000Z', [
            attachment('att-doc', {
              file_name: 'contract.docx',
              file_content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            }),
            attachment('att-jpg', { file_name: 'photo.JPG', file_content_type: 'application/octet-stream' }),
          ]),
        ]),
    });

    const result = await pullQontoReceipts(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.unsupported).toBe(1);
    expect(result.imported).toBe(1);
    expect(context.data.importDocument).toHaveBeenCalledTimes(1);
    expect(context.data.importDocument).toHaveBeenCalledWith(
      expect.objectContaining({ fileName: 'photo.JPG', contentType: 'image/jpeg', externalRef: 'qonto:attachment:att-jpg' })
    );
    const downloaded = fetchCalls().filter((call) => call.url.hostname === S3_HOST).map((call) => call.url.pathname);
    expect(downloaded).toEqual(['/att-jpg.pdf']);
    expect(context.state.set).toHaveBeenCalledWith(stateKey('acc-main'), { updatedAtFrom: '2026-12-01T10:00:00.000Z' });
  });

  it('does not download or import an attachment again on the next run', async () => {
    const state = new Map<string, unknown>();
    const mappings: MappingRecord[] = [];
    const page = () =>
      listPage('transactions', [transaction('tx-1', '2026-12-01T10:00:00.000Z', [attachment('att-1')])]);

    const first = createMockContext({}, { state, mappings });
    routeQonto({ 'acc-main': page });
    await pullQontoReceipts(SCHEDULE_INPUT, first);

    mockFetch.mockReset();
    const second = createMockContext({}, { state, mappings });
    routeQonto({ 'acc-main': page });
    const result = await pullQontoReceipts(SCHEDULE_INPUT, second);

    expect(first.data.importDocument).toHaveBeenCalledTimes(1);
    expect(second.data.importDocument).not.toHaveBeenCalled();
    expect(result.duplicates).toBe(1);
    expect(result.imported).toBe(0);
    expect(fetchCalls().some((call) => call.url.hostname === S3_HOST)).toBe(false);
    const listing = apiCalls('/v2/transactions').find((c) => c.url.searchParams.get('bank_account_id') === 'acc-main');
    expect(listing!.url.searchParams.get('updated_at_from')).toBe('2026-12-01T10:00:00.000Z');
  });

  it('continues from the newest updated_at of each completed page', async () => {
    const context = createMockContext();
    const tx1 = transaction('tx-1', '2026-12-01T10:00:00.000Z', [attachment('att-1')]);
    const tx2 = transaction('tx-2', '2026-12-01T11:00:00.000Z', [attachment('att-2')]);
    const tx3 = transaction('tx-3', '2026-12-01T12:00:00.000Z', [attachment('att-3')]);
    routeQonto({
      'acc-main': (url) =>
        url.searchParams.get('updated_at_from') === '2026-12-01T11:00:00.000Z'
          ? listPage('transactions', [tx2, tx3])
          : listPage('transactions', [tx1, tx2], 2),
    });

    const result = await pullQontoReceipts(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(3);
    expect(result.processed).toBe(3);
    const mainListings = apiCalls('/v2/transactions').filter(
      (call) => call.url.searchParams.get('bank_account_id') === 'acc-main'
    );
    expect(mainListings).toHaveLength(2);
    expect(mainListings[1]!.url.searchParams.get('updated_at_from')).toBe('2026-12-01T11:00:00.000Z');
    expect(mainListings[1]!.url.searchParams.get('page')).toBe('1');
    const saved = (context.state.set as ReturnType<typeof vi.fn>).mock.calls
      .filter(([key]) => key === stateKey('acc-main'))
      .map(([, value]) => value);
    expect(saved).toEqual([{ updatedAtFrom: '2026-12-01T11:00:00.000Z' }, { updatedAtFrom: '2026-12-01T12:00:00.000Z' }]);
  });

  it('follows the page number when a whole page shares one updated_at', async () => {
    const context = createMockContext({ bankAccount: 'acc-main' });
    const sameTime = '2026-12-01T10:00:00.000Z';
    routeQonto({
      'acc-main': (url) =>
        url.searchParams.get('page') === '2'
          ? listPage('transactions', [transaction('tx-2', sameTime, [attachment('att-2')])], null, 2)
          : listPage('transactions', [transaction('tx-1', sameTime, [attachment('att-1')])], 2),
    });
    (context.state.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ updatedAtFrom: sameTime });

    const result = await pullQontoReceipts(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(2);
    const pages = apiCalls('/v2/transactions').map((call) => call.url.searchParams.get('page'));
    expect(pages).toEqual(['1', '2']);
  });

  it('keeps the checkpoint before a page whose import failed', async () => {
    const context = createMockContext({ bankAccount: 'acc-main' });
    const tx1 = transaction('tx-1', '2026-12-01T10:00:00.000Z', [attachment('att-1')]);
    const tx2 = transaction('tx-2', '2026-12-01T11:00:00.000Z', [attachment('att-2')]);
    const tx3 = transaction('tx-3', '2026-12-01T12:00:00.000Z', [attachment('att-3')]);
    routeQonto({
      'acc-main': (url) =>
        url.searchParams.get('updated_at_from') === '2026-12-01T10:00:00.000Z'
          ? listPage('transactions', [tx1, tx2, tx3], 2)
          : listPage('transactions', [tx1], 2),
    });
    (context.data.importDocument as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ documentId: 'doc-1', duplicate: false })
      .mockRejectedValueOnce(new Error('Document limit reached'))
      .mockResolvedValueOnce({ documentId: 'doc-3', duplicate: false });

    const result = await pullQontoReceipts(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.imported).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.failures).toEqual([{ externalId: 'attachment:att-2', reason: 'Document limit reached' }]);
    expect(context.state.set).toHaveBeenCalledTimes(1);
    expect(context.state.set).toHaveBeenCalledWith(stateKey('acc-main'), { updatedAtFrom: '2026-12-01T10:00:00.000Z' });
    // The failed page ends the walk: no third listing request.
    expect(apiCalls('/v2/transactions')).toHaveLength(2);
  });

  it('uses the initial lookback on the first run and the stored checkpoint afterwards', async () => {
    const fresh = createMockContext({ bankAccount: 'acc-main', initialSyncLookbackDays: 7 });
    routeQonto({});
    await pullQontoReceipts(SCHEDULE_INPUT, fresh);
    const from = Date.parse(apiCalls('/v2/transactions')[0]!.url.searchParams.get('updated_at_from')!);
    expect(Math.abs(from - (Date.now() - 7 * 24 * 3600 * 1000))).toBeLessThan(60_000);

    mockFetch.mockReset();
    const state = new Map<string, unknown>([[stateKey('acc-main'), { updatedAtFrom: '2026-11-20T08:00:00.000Z' }]]);
    const resumed = createMockContext({ bankAccount: 'acc-main' }, { state });
    routeQonto({});
    await pullQontoReceipts(SCHEDULE_INPUT, resumed);
    expect(apiCalls('/v2/transactions')[0]!.url.searchParams.get('updated_at_from')).toBe('2026-11-20T08:00:00.000Z');
  });

  it('only reads the bank account set in the settings', async () => {
    const context = createMockContext({ bankAccount: ACCOUNT_MAIN.iban.toLowerCase() });
    routeQonto({});

    const result = await pullQontoReceipts(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(apiCalls('/v2/transactions').map((call) => call.url.searchParams.get('bank_account_id'))).toEqual(['acc-main']);
  });

  it('fetches a fresh download URL when the listing embedded none', async () => {
    const context = createMockContext({ bankAccount: 'acc-main' });
    routeQonto(
      {
        'acc-main': () =>
          listPage('transactions', [
            transaction('tx-1', '2026-12-01T10:00:00.000Z', [], { attachment_ids: ['att-9'], attachments: null }),
          ]),
      },
      (url) => (url.pathname === '/v2/attachments/att-9' ? jsonResponse({ attachment: attachment('att-9') }) : undefined)
    );

    const result = await pullQontoReceipts(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(1);
    expect(apiCalls('/v2/attachments/att-9')[0]!.init.headers?.Authorization).toBe(AUTH_HEADER);
    expect(context.data.importDocument).toHaveBeenCalledWith(
      expect.objectContaining({ externalRef: 'qonto:attachment:att-9', contentBase64: 'BASE64:att-9.pdf' })
    );
  });

  it('stops at the per-run file limit and leaves the rest for the next run', async () => {
    const context = createMockContext({ bankAccount: 'acc-main' });
    const transactions = Array.from({ length: 60 }, (_, i) =>
      transaction(`tx-${i}`, new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(), [attachment(`att-${i}`)])
    );
    routeQonto({
      'acc-main': (url) => {
        const from = Date.parse(url.searchParams.get('updated_at_from')!);
        const remaining = transactions.filter((tx) => Date.parse(tx.updated_at as string) >= from);
        return listPage('transactions', remaining.slice(0, 25), remaining.length > 25 ? 2 : null);
      },
    });

    const result = await pullQontoReceipts(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.limitReached).toBe(true);
    expect(result.imported).toBe(50);
    expect(apiCalls('/v2/transactions')).toHaveLength(3);
    // The third page stopped halfway, so the checkpoint stays at the end of the second page.
    const lastSaved = (context.state.set as ReturnType<typeof vi.fn>).mock.calls.at(-1);
    expect(lastSaved).toEqual([stateKey('acc-main'), { updatedAtFrom: transactions[48]!.updated_at }]);
    expect(context.data.importDocument).not.toHaveBeenCalledWith(
      expect.objectContaining({ externalRef: 'qonto:attachment:att-50' })
    );
  });

  it('stops the run when Qonto rejects the credentials', async () => {
    const context = createMockContext();
    routeFetch((url) =>
      url.pathname === '/v2/organization'
        ? qontoError(401, 'authorization_token_invalid', 'authorization token invalid')
        : undefined
    );

    const result = await pullQontoReceipts(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Check the login and the secret key');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(context.data.importDocument).not.toHaveBeenCalled();
    expect(context.state.set).not.toHaveBeenCalled();
  });

  it('retries a rate-limited transaction listing', async () => {
    vi.useFakeTimers();
    const context = createMockContext({ bankAccount: 'acc-main' });
    let listingCalls = 0;
    routeQonto({
      'acc-main': () => {
        listingCalls += 1;
        return listingCalls === 1
          ? qontoError(429, 'too_many_requests', 'Too many requests for this organization. Retry later.')
          : listPage('transactions', [transaction('tx-1', '2026-12-01T10:00:00.000Z', [attachment('att-1')])]);
      },
    });

    const promise = pullQontoReceipts(SCHEDULE_INPUT, context);
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    expect(listingCalls).toBe(2);
  });

  it('reports a failing account and still imports from the others', async () => {
    const context = createMockContext();
    routeQonto({
      'acc-main': () => qontoError(404, 'not_found', 'Bank account not found'),
      'acc-tax': () =>
        listPage('transactions', [transaction('tx-2', '2026-12-02T09:00:00.000Z', [attachment('att-2')])]),
    });

    const result = await pullQontoReceipts(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.imported).toBe(1);
    expect(result.failures).toEqual([
      {
        externalId: 'bank-account:acc-main',
        reason: 'Qonto request /v2/transactions failed with status 404: Bank account not found.',
      },
    ]);
  });
});
