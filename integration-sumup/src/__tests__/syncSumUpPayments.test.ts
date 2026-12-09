import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleInput } from '@invoiceleaf/integration-sdk';
import { syncSumUpPayments } from '../handlers/syncSumUpPayments.js';
import {
  createMockContext,
  historyPage,
  jsonResponse,
  membershipsResponse,
  mockFetch,
  problemResponse,
  requestedUrl,
  transaction,
} from './helpers.js';

const SCHEDULE_INPUT = { scheduledAt: '2026-12-09T00:00:00Z' } as ScheduleInput;
const STATE_KEY = 'sumup:transactionsSyncWindow';
const HISTORY_URL = 'https://api.sumup.com/v2.1/merchants/MH4H92C7/transactions/history?';

function historyRequests(): string[] {
  return mockFetch.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('/transactions/history?'));
}

function changesSinceOf(url: string): string {
  const match = /changes_since=([^&]+)/.exec(url);
  return decodeURIComponent(match![1]!);
}

/** Keep state and mappings in memory so consecutive runs see each other's writes. */
function withMemory(context: ReturnType<typeof createMockContext>): { state: () => unknown } {
  let state: unknown = null;
  (context.state.get as ReturnType<typeof vi.fn>).mockImplementation(async () => state);
  (context.state.set as ReturnType<typeof vi.fn>).mockImplementation(async (_key: string, value: unknown) => {
    state = value;
  });
  const recorded = new Map<string, string>();
  (context.mappings.upsert as ReturnType<typeof vi.fn>).mockImplementation(
    async (input: { externalId: string; localId: string }) => {
      recorded.set(input.externalId, input.localId);
    }
  );
  (context.mappings.findByExternal as ReturnType<typeof vi.fn>).mockImplementation(
    async (input: { externalId: string }) =>
      recorded.has(input.externalId)
        ? { system: 'sumup', entity: 'payment', localId: recorded.get(input.externalId), externalId: input.externalId }
        : null
  );
  return { state: () => state };
}

function invoice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  // Money fields arrive from the runtime as decimal strings.
  return {
    id: 'doc-42',
    invoiceId: 'RE-2026-001',
    currency: { code: 'EUR' },
    accountingType: 'RECEIVABLE',
    documentStatus: 'SENT',
    paymentStatus: 'UNPAID',
    totalAmount: '10.10',
    amountDue: '10.10',
    ...overrides,
  };
}

function documentsResult(items: Array<Record<string, unknown>>): object {
  return { items, total: items.length, page: 1, limit: 10, hasMore: false };
}

describe('syncSumUpPayments', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('records a successful card payment as an unmatched incoming payment', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    mockFetch.mockResolvedValueOnce(historyPage([transaction()]));
    const before = Date.now();

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.recorded).toBe(1);
    expect(result.unmatched).toBe(1);
    expect(context.payments.create).toHaveBeenCalledWith({
      paymentDate: '2026-12-04',
      amount: '10.10',
      currency: 'EUR',
      direction: 'INCOMING',
      reference: 'SumUp transaction TEENSK4W2K',
      notes: 'Method: SumUp (POS, contactless, VISA)',
      externalRef: 'sumup:transaction:410fc44a-5956-44e1-b5cc-19c6f8d727a4',
      allocations: undefined,
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        system: 'sumup',
        entity: 'payment',
        localId: 'payment-1',
        externalId: '410fc44a-5956-44e1-b5cc-19c6f8d727a4',
        metadata: expect.objectContaining({ transactionCode: 'TEENSK4W2K', amount: '10.10' }),
      })
    );
    const url = requestedUrl(0);
    expect(url.startsWith(HISTORY_URL)).toBe(true);
    expect(url).toContain('order=ascending');
    expect(url).toContain('limit=50');
    expect(url).toContain('statuses%5B%5D=SUCCESSFUL');
    expect(url).toContain('types%5B%5D=PAYMENT');
    // The window is complete, so the next one starts shortly before this run.
    const saved = (context.state.set as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(saved[0]).toBe(STATE_KEY);
    const next = saved[1] as { changesSince: string; resumeQuery?: string };
    expect(next.resumeQuery).toBeUndefined();
    expect(before - Date.parse(next.changesSince)).toBeGreaterThanOrEqual(10 * 60 * 1000 - 1000);
    expect(before - Date.parse(next.changesSince)).toBeLessThan(10 * 60 * 1000 + 1000);
  });

  it('allocates a payment whose description names exactly one open invoice', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    (context.data.listDocuments as ReturnType<typeof vi.fn>).mockResolvedValue(
      documentsResult([invoice(), invoice({ id: 'doc-43', invoiceId: 'RE-2026-0011' })])
    );
    mockFetch.mockResolvedValueOnce(historyPage([transaction({ product_summary: 'Invoice RE-2026-001', payment_type: 'ECOM' })]));

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.allocated).toBe(1);
    expect(context.data.listDocuments).toHaveBeenCalledWith({ search: 'RE-2026-001', limit: 10 });
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        notes: 'Description: Invoice RE-2026-001\nMethod: SumUp (ECOM, contactless, VISA)',
        allocations: [{ documentId: 'doc-42', amount: '10.10' }],
      })
    );
  });

  it.each([
    ['in another currency', { currency: { code: 'CHF' } }],
    ['already paid', { paymentStatus: 'PAID' }],
    ['without an amount due (string amount)', { amountDue: '0.00' }],
  ])('does not allocate to an invoice %s', async (_label, overrides) => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    (context.data.listDocuments as ReturnType<typeof vi.fn>).mockResolvedValue(documentsResult([invoice(overrides)]));
    mockFetch.mockResolvedValueOnce(historyPage([transaction({ product_summary: 'Invoice RE-2026-001' })]));

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.allocated).toBe(0);
    expect(result.unmatched).toBe(1);
  });

  it('leaves a payment unmatched when two open invoices carry the number', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    (context.data.listDocuments as ReturnType<typeof vi.fn>).mockResolvedValue(
      documentsResult([invoice(), invoice({ id: 'doc-77' })])
    );
    mockFetch.mockResolvedValueOnce(historyPage([transaction({ product_summary: 'RE-2026-001' })]));

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.unmatched).toBe(1);
    expect(context.payments.create).toHaveBeenCalledWith(expect.objectContaining({ allocations: undefined }));
  });

  it('does not search invoices for descriptions without an invoice number', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    mockFetch.mockResolvedValueOnce(historyPage([transaction({ product_summary: 'Cappuccino x2' })]));

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.unmatched).toBe(1);
    expect(context.data.listDocuments).not.toHaveBeenCalled();
  });

  it('skips unmatched transactions when recording them is disabled', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7', recordUnmatchedTransactions: false });
    mockFetch.mockResolvedValueOnce(historyPage([transaction()]));

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.skipped).toBe(1);
    expect(context.payments.create).not.toHaveBeenCalled();
  });

  it('skips transactions that are not successful payments with an amount', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    mockFetch.mockResolvedValueOnce(
      historyPage([
        transaction({ transaction_id: 't1', status: 'PENDING' }),
        transaction({ transaction_id: 't2', status: 'REFUNDED' }),
        transaction({ transaction_id: 't3', type: 'REFUND' }),
        transaction({ transaction_id: 't4', amount: 0 }),
        transaction({ transaction_id: 't5', amount: 25 }),
      ])
    );

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.skipped).toBe(4);
    expect(result.recorded).toBe(1);
    expect(context.payments.create).toHaveBeenCalledTimes(1);
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: '25.00', externalRef: 'sumup:transaction:t5' })
    );
  });

  it('skips transactions already recorded via mapping', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    (context.mappings.findByExternal as ReturnType<typeof vi.fn>).mockResolvedValue({
      system: 'sumup',
      entity: 'payment',
      localId: 'payment-9',
      externalId: '410fc44a-5956-44e1-b5cc-19c6f8d727a4',
    });
    mockFetch.mockResolvedValueOnce(historyPage([transaction()]));

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.skipped).toBe(1);
    expect(context.payments.create).not.toHaveBeenCalled();
  });

  it('continues from the last window and does not record a transaction twice', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    const memory = withMemory(context);
    mockFetch.mockResolvedValueOnce(historyPage([transaction()])).mockResolvedValueOnce(historyPage([transaction()]));

    const first = await syncSumUpPayments(SCHEDULE_INPUT, context);
    const firstWindowEnd = (memory.state() as { changesSince: string }).changesSince;
    const second = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(first.recorded).toBe(1);
    expect(second.recorded).toBe(0);
    expect(second.skipped).toBe(1);
    expect(context.payments.create).toHaveBeenCalledTimes(1);
    expect(changesSinceOf(historyRequests()[1]!)).toBe(firstWindowEnd);
  });

  it('follows the next link of the history until the last page', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    const nextQuery = 'limit=50&oldest_ref=090df9bf-93b7-40f1-8181-fbdb236568a1&order=ascending';
    mockFetch
      .mockResolvedValueOnce(historyPage([transaction({ transaction_id: 't1' })], nextQuery))
      .mockResolvedValueOnce(historyPage([transaction({ transaction_id: 't2' })]));

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.recorded).toBe(2);
    expect(historyRequests()[1]).toBe(`${HISTORY_URL}${nextQuery}`);
    // The checkpoint moves after each page: first to the next page, then to the end of the window.
    const saves = (context.state.set as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1]) as Array<{
      resumeQuery?: string;
    }>;
    expect(saves).toHaveLength(2);
    expect(saves[0]!.resumeQuery).toBe(nextQuery);
    expect(saves[1]!.resumeQuery).toBeUndefined();
  });

  it('stops at the run limit and resumes the same window on the next run', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7', maxTransactionsPerRun: 2 });
    const memory = withMemory(context);
    mockFetch
      .mockResolvedValueOnce(
        historyPage([transaction({ transaction_id: 't1' }), transaction({ transaction_id: 't2' })], 'oldest_ref=r2&order=ascending')
      )
      .mockResolvedValueOnce(historyPage([transaction({ transaction_id: 't3' })]));

    const first = await syncSumUpPayments(SCHEDULE_INPUT, context);
    const afterFirst = memory.state() as { changesSince: string; windowEnd: string; resumeQuery: string };

    expect(first.recorded).toBe(2);
    expect(historyRequests()).toHaveLength(1);
    expect(afterFirst.resumeQuery).toBe('oldest_ref=r2&order=ascending');
    expect(afterFirst.changesSince).toBe(changesSinceOf(historyRequests()[0]!));

    const second = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(second.recorded).toBe(1);
    expect(historyRequests()[1]).toBe(`${HISTORY_URL}oldest_ref=r2&order=ascending`);
    // The window is now complete: the next one starts where the first run's window ended.
    expect(memory.state()).toEqual({ changesSince: afterFirst.windowEnd });
  });

  it('keeps the checkpoint on a page with a failure and reads that page again', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    const memory = withMemory(context);
    (context.payments.create as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ paymentId: 'payment-1', duplicate: false, status: 'UNMATCHED' })
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ paymentId: 'payment-3', duplicate: false, status: 'UNMATCHED' });
    mockFetch
      .mockResolvedValueOnce(historyPage([transaction({ transaction_id: 't1' })], 'oldest_ref=r1'))
      .mockResolvedValueOnce(
        historyPage([transaction({ transaction_id: 't2' }), transaction({ transaction_id: 't3' })], 'oldest_ref=r3')
      );

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.failed).toBe(1);
    expect(result.recorded).toBe(2);
    expect(result.failures).toEqual([{ externalId: 't2', reason: 'boom' }]);
    // Only the first page was completed; the failed page is the resume point.
    expect((memory.state() as { resumeQuery: string }).resumeQuery).toBe('oldest_ref=r1');
    expect(historyRequests()).toHaveLength(2);
  });

  it('does not move the checkpoint when the first page fails', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    (context.payments.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom'));
    mockFetch.mockResolvedValueOnce(historyPage([transaction()]));

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.failed).toBe(1);
    expect(result.checkpointUpdated).toBe(false);
    expect(context.state.set).not.toHaveBeenCalled();
  });

  it('discovers the merchant code when none is configured', async () => {
    const context = createMockContext();
    mockFetch
      .mockResolvedValueOnce(membershipsResponse([{ code: 'MH4H92C7', name: 'Cafe Koala' }]))
      .mockResolvedValueOnce(historyPage([transaction()]));

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.recorded).toBe(1);
    expect(historyRequests()[0]!.startsWith(HISTORY_URL)).toBe(true);
  });

  it('fails the run with a clear message when the API key is rejected', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    mockFetch.mockResolvedValue(problemResponse(401, 'Unauthorized', 'Unauthorized.'));

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe('SumUp rejected the API key: Unauthorized.');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(context.state.set).not.toHaveBeenCalled();
  });

  it.each([429, 500])('retries the history request after a %s response', async (status) => {
    const context = createMockContext({ merchantCode: 'MH4H92C7' });
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ title: 'Try again', status }, status))
      .mockResolvedValueOnce(historyPage([transaction()]));

    const result = await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.recorded).toBe(1);
    expect(historyRequests()).toHaveLength(2);
  });

  it('asks for no more transactions than the run limit on the first page', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7', maxTransactionsPerRun: 5 });
    mockFetch.mockResolvedValueOnce(historyPage([]));

    await syncSumUpPayments(SCHEDULE_INPUT, context);

    expect(requestedUrl(0)).toContain('limit=5&');
  });

  it('starts from the configured lookback when no checkpoint exists', async () => {
    const context = createMockContext({ merchantCode: 'MH4H92C7', initialSyncLookbackDays: 3 });
    mockFetch.mockResolvedValueOnce(historyPage([]));
    const before = Date.now();

    await syncSumUpPayments(SCHEDULE_INPUT, context);

    const since = Date.parse(changesSinceOf(requestedUrl(0)));
    expect(before - since).toBeGreaterThanOrEqual(3 * 24 * 3600 * 1000 - 1000);
    expect(before - since).toBeLessThan(3 * 24 * 3600 * 1000 + 1000);
  });
});
