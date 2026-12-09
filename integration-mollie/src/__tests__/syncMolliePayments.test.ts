import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleInput } from '@invoiceleaf/integration-sdk';
import { syncMolliePayments } from '../handlers/syncMolliePayments.js';
import {
  createMockContext,
  errorResponse,
  fetchedUrl,
  jsonResponse,
  mockFetch,
  molliePayment,
  paymentsPage,
} from './helpers.js';

const SCHEDULE_INPUT: ScheduleInput = { scheduledTime: '2026-12-09T10:40:00Z' };
const STATE_KEY = 'mollie:paymentSync';

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3600_000).toISOString();
}

function withState(
  context: ReturnType<typeof createMockContext>,
  state: { mode?: string; lastPaymentId: string; pendingPaymentIds?: string[] }
): void {
  (context.state.get as ReturnType<typeof vi.fn>).mockResolvedValue({
    mode: 'live',
    pendingPaymentIds: [],
    ...state,
  });
}

function document(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  // Money fields arrive from the runtime as decimal strings.
  return {
    id: 'doc-1',
    invoiceId: 'RE-2026-001',
    currency: { code: 'EUR' },
    paymentStatus: 'UNPAID',
    totalAmount: '119.00',
    amountDue: '119.00',
    ...overrides,
  };
}

function documentsResult(items: Record<string, unknown>[]): object {
  return { items, total: items.length, page: 1, limit: 10, hasMore: false };
}

describe('syncMolliePayments', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  describe('first run', () => {
    it('records paid payments, tracks open ones and stops at the end of the lookback window', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValueOnce(
        paymentsPage(
          [
            molliePayment({ id: 'tr_3', createdAt: hoursAgo(1) }),
            molliePayment({ id: 'tr_2', status: 'expired', createdAt: hoursAgo(2) }),
            molliePayment({ id: 'tr_1', status: 'open', method: 'banktransfer', createdAt: hoursAgo(3) }),
            molliePayment({ id: 'tr_0', createdAt: hoursAgo(31 * 24) }),
          ],
          'tr_older'
        )
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(fetchedUrl(0)).toBe('https://api.mollie.com/v2/payments?limit=250&sort=desc');
      expect(result.processed).toBe(3);
      expect(result.recorded).toBe(1);
      expect(result.unmatched).toBe(1);
      expect(result.skipped).toBe(1);
      expect(result.pending).toBe(1);
      expect(context.payments.create).toHaveBeenCalledTimes(1);
      expect(context.payments.create).toHaveBeenCalledWith({
        paymentDate: '2026-12-08',
        amount: '119.00',
        currency: 'EUR',
        direction: 'INCOMING',
        reference: 'Mollie payment tr_3',
        notes: 'Order 4711\nMethod: creditcard\nPayer: Ada Lovelace',
        externalRef: 'mollie:payment:tr_3',
        allocations: undefined,
      });
      expect(context.mappings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          system: 'mollie',
          entity: 'payment',
          localId: 'payment-1',
          externalId: 'tr_3',
          metadata: expect.objectContaining({ method: 'creditcard', mode: 'live', allocatedDocumentId: null }),
        })
      );
      expect(context.state.set).toHaveBeenCalledWith(STATE_KEY, {
        mode: 'live',
        lastPaymentId: 'tr_3',
        pendingPaymentIds: ['tr_1'],
      });
      expect(result.checkpointUpdated).toBe(true);
    });

    it('walks back across pages and processes the window oldest first', async () => {
      const context = createMockContext();
      mockFetch
        .mockResolvedValueOnce(
          paymentsPage(
            [molliePayment({ id: 'tr_d', createdAt: hoursAgo(1) }), molliePayment({ id: 'tr_c', createdAt: hoursAgo(2) })],
            'tr_b'
          )
        )
        .mockResolvedValueOnce(
          paymentsPage([
            molliePayment({ id: 'tr_b', createdAt: hoursAgo(3) }),
            molliePayment({ id: 'tr_a', createdAt: hoursAgo(4) }),
          ])
        );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(fetchedUrl(1)).toBe('https://api.mollie.com/v2/payments?limit=250&sort=desc&from=tr_b');
      expect(result.recorded).toBe(4);
      const refs = (context.payments.create as ReturnType<typeof vi.fn>).mock.calls.map(
        ([input]) => (input as { externalRef: string }).externalRef
      );
      expect(refs).toEqual([
        'mollie:payment:tr_a',
        'mollie:payment:tr_b',
        'mollie:payment:tr_c',
        'mollie:payment:tr_d',
      ]);
      expect(context.state.set).toHaveBeenCalledWith(STATE_KEY, expect.objectContaining({ lastPaymentId: 'tr_d' }));
    });

    it('uses the configured lookback window', async () => {
      const context = createMockContext({ initialSyncLookbackDays: 1 });
      mockFetch.mockResolvedValueOnce(
        paymentsPage([
          molliePayment({ id: 'tr_new', createdAt: hoursAgo(5) }),
          molliePayment({ id: 'tr_two_days', createdAt: hoursAgo(48) }),
        ])
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.processed).toBe(1);
      expect(context.payments.create).toHaveBeenCalledTimes(1);
      expect(context.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({ externalRef: 'mollie:payment:tr_new' })
      );
    });

    it('processes at most maxPaymentsPerRun, oldest first, and continues from there', async () => {
      const context = createMockContext({ maxPaymentsPerRun: 2 });
      mockFetch.mockResolvedValueOnce(
        paymentsPage([
          molliePayment({ id: 'tr_3', createdAt: hoursAgo(1) }),
          molliePayment({ id: 'tr_2', createdAt: hoursAgo(2) }),
          molliePayment({ id: 'tr_1', createdAt: hoursAgo(3) }),
        ])
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.processed).toBe(2);
      expect(context.state.set).toHaveBeenCalledWith(STATE_KEY, expect.objectContaining({ lastPaymentId: 'tr_2' }));
    });

    it('starts over from the lookback window when the API key mode changed', async () => {
      const context = createMockContext();
      withState(context, { mode: 'test', lastPaymentId: 'tr_test', pendingPaymentIds: ['tr_test_open'] });
      mockFetch.mockResolvedValueOnce(paymentsPage([molliePayment({ id: 'tr_live', createdAt: hoursAgo(1) })]));

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(fetchedUrl(0)).toBe('https://api.mollie.com/v2/payments?limit=250&sort=desc');
      expect(result.recorded).toBe(1);
      expect(context.state.set).toHaveBeenCalledWith(STATE_KEY, {
        mode: 'live',
        lastPaymentId: 'tr_live',
        pendingPaymentIds: [],
      });
    });
  });

  describe('later runs', () => {
    it('lists ascending from the checkpoint and skips the checkpoint payment itself', async () => {
      const context = createMockContext();
      withState(context, { lastPaymentId: 'tr_1' });
      mockFetch.mockResolvedValueOnce(paymentsPage([molliePayment({ id: 'tr_1' }), molliePayment({ id: 'tr_2' })]));

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(fetchedUrl(0)).toBe('https://api.mollie.com/v2/payments?limit=101&sort=asc&from=tr_1');
      expect(result.processed).toBe(1);
      expect(context.payments.create).toHaveBeenCalledTimes(1);
      expect(context.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({ externalRef: 'mollie:payment:tr_2' })
      );
      expect(result.checkpointUpdated).toBe(true);
      expect(context.state.set).toHaveBeenCalledWith(STATE_KEY, {
        mode: 'live',
        lastPaymentId: 'tr_2',
        pendingPaymentIds: [],
      });
    });

    it('follows the next link across pages', async () => {
      const context = createMockContext();
      withState(context, { lastPaymentId: 'tr_1' });
      mockFetch
        .mockResolvedValueOnce(paymentsPage([molliePayment({ id: 'tr_1' }), molliePayment({ id: 'tr_2' })], 'tr_3'))
        .mockResolvedValueOnce(paymentsPage([molliePayment({ id: 'tr_3' })]));

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(fetchedUrl(1)).toBe('https://api.mollie.com/v2/payments?limit=100&sort=asc&from=tr_3');
      expect(result.processed).toBe(2);
      expect(result.recorded).toBe(2);
      expect(context.state.set).toHaveBeenCalledWith(STATE_KEY, expect.objectContaining({ lastPaymentId: 'tr_3' }));
    });

    it('does not write state when nothing changed', async () => {
      const context = createMockContext();
      withState(context, { lastPaymentId: 'tr_1' });
      mockFetch.mockResolvedValueOnce(paymentsPage([molliePayment({ id: 'tr_1' })]));

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.success).toBe(true);
      expect(result.processed).toBe(0);
      expect(context.state.set).not.toHaveBeenCalled();
    });

    it('skips payments already recorded (dedupe on re-run)', async () => {
      const context = createMockContext();
      withState(context, { lastPaymentId: 'tr_1' });
      (context.mappings.findByExternal as ReturnType<typeof vi.fn>).mockImplementation(
        async (input: { entity: string; externalId: string }) =>
          input.externalId === 'tr_2'
            ? { system: 'mollie', entity: 'payment', localId: 'payment-9', externalId: 'tr_2' }
            : null
      );
      mockFetch.mockResolvedValueOnce(paymentsPage([molliePayment({ id: 'tr_1' }), molliePayment({ id: 'tr_2' })]));

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.skipped).toBe(1);
      expect(result.recorded).toBe(0);
      expect(context.payments.create).not.toHaveBeenCalled();
      expect(context.state.set).toHaveBeenCalledWith(STATE_KEY, expect.objectContaining({ lastPaymentId: 'tr_2' }));
    });

    it('does not advance the checkpoint past a failed payment', async () => {
      const context = createMockContext();
      withState(context, { lastPaymentId: 'tr_1' });
      (context.payments.create as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({ paymentId: 'payment-3', duplicate: false, status: 'UNMATCHED' });
      mockFetch.mockResolvedValueOnce(
        paymentsPage([molliePayment({ id: 'tr_1' }), molliePayment({ id: 'tr_2' }), molliePayment({ id: 'tr_3' })])
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.failed).toBe(1);
      expect(result.failures).toEqual([{ externalId: 'tr_2', reason: 'boom' }]);
      expect(result.recorded).toBe(1);
      expect(result.checkpointUpdated).toBe(false);
      expect(context.state.set).not.toHaveBeenCalled();
    });

    it('re-checks pending payments: records paid ones, keeps unfinished ones, drops final and missing ones', async () => {
      const context = createMockContext();
      withState(context, { lastPaymentId: 'tr_9', pendingPaymentIds: ['tr_bank', 'tr_dd', 'tr_exp', 'tr_gone'] });
      mockFetch.mockImplementation(async (url: string) => {
        if (url.endsWith('/payments/tr_bank')) {
          return jsonResponse(
            molliePayment({
              id: 'tr_bank',
              method: 'banktransfer',
              createdAt: '2026-12-01T09:00:00+00:00',
              paidAt: '2026-12-04T08:00:00+00:00',
              details: { consumerName: 'ACME GmbH', consumerAccount: 'DE89370400440532013000' },
            })
          );
        }
        if (url.endsWith('/payments/tr_dd')) {
          return jsonResponse(molliePayment({ id: 'tr_dd', status: 'pending', method: 'directdebit' }));
        }
        if (url.endsWith('/payments/tr_exp')) {
          return jsonResponse(molliePayment({ id: 'tr_exp', status: 'expired' }));
        }
        if (url.endsWith('/payments/tr_gone')) {
          return errorResponse(404, 'No payment exists with token tr_gone.');
        }
        return paymentsPage([molliePayment({ id: 'tr_9' })]);
      });

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.success).toBe(true);
      expect(result.recorded).toBe(1);
      expect(result.skipped).toBe(1);
      expect(result.pending).toBe(1);
      expect(context.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentDate: '2026-12-04',
          externalRef: 'mollie:payment:tr_bank',
          notes: 'Order 4711\nMethod: banktransfer\nPayer: ACME GmbH',
        })
      );
      expect(result.checkpointUpdated).toBe(false);
      expect(context.state.set).toHaveBeenCalledWith(STATE_KEY, {
        mode: 'live',
        lastPaymentId: 'tr_9',
        pendingPaymentIds: ['tr_dd'],
      });
    });

    it('keeps a pending payment whose re-check failed', async () => {
      const context = createMockContext();
      withState(context, { lastPaymentId: 'tr_9', pendingPaymentIds: ['tr_bank'] });
      (context.payments.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('backend down'));
      mockFetch.mockImplementation(async (url: string) =>
        url.endsWith('/payments/tr_bank')
          ? jsonResponse(molliePayment({ id: 'tr_bank' }))
          : paymentsPage([molliePayment({ id: 'tr_9' })])
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.failed).toBe(1);
      expect(result.pending).toBe(1);
      expect(context.state.set).not.toHaveBeenCalled();
    });
  });

  describe('allocation', () => {
    it('allocates when the description holds the invoice number of exactly one open document', async () => {
      const context = createMockContext();
      (context.data.listDocuments as ReturnType<typeof vi.fn>).mockResolvedValue(
        documentsResult([document(), document({ id: 'doc-2', invoiceId: 'RE-2026-0010' })])
      );
      mockFetch.mockResolvedValueOnce(
        paymentsPage([molliePayment({ description: 'Invoice RE-2026-001.', createdAt: hoursAgo(1) })])
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.allocated).toBe(1);
      expect(result.unmatched).toBe(0);
      expect(context.data.listDocuments).toHaveBeenCalledTimes(1);
      expect(context.data.listDocuments).toHaveBeenCalledWith({ search: 'RE-2026-001', limit: 10 });
      expect(context.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({ allocations: [{ documentId: 'doc-1', amount: '119.00' }] })
      );
      expect(context.mappings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ invoiceNumber: 'RE-2026-001', allocatedDocumentId: 'doc-1' }),
        })
      );
    });

    it('allocates by an invoice number in the metadata and allocates the Mollie amount', async () => {
      const context = createMockContext();
      (context.data.listDocuments as ReturnType<typeof vi.fn>).mockImplementation(
        async (params: { search: string }) =>
          documentsResult(params.search === 'RE-77' ? [document({ id: 'doc-77', invoiceId: 'RE-77' })] : [])
      );
      mockFetch.mockResolvedValueOnce(
        paymentsPage([
          molliePayment({
            description: 'Webshop order',
            metadata: { invoice_number: 'RE-77', customer: 'cst_abc' },
            amount: { value: '50.00', currency: 'EUR' },
            createdAt: hoursAgo(1),
          }),
        ])
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.allocated).toBe(1);
      expect(context.data.listDocuments).toHaveBeenCalledWith({ search: 'RE-77', limit: 10 });
      // A partial payment allocates what was paid, not the document's '119.00'.
      expect(context.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({ amount: '50.00', allocations: [{ documentId: 'doc-77', amount: '50.00' }] })
      );
    });

    it.each([
      ['the invoice number only partly matches', [document({ invoiceId: 'RE-2026-0012' })]],
      ['the document is already paid', [document({ paymentStatus: 'PAID' })]],
      ['the document is cancelled', [document({ documentStatus: 'CANCELLED' })]],
      ['the document has another currency', [document({ currency: { code: 'USD' } })]],
      ['two open documents carry the number', [document(), document({ id: 'doc-2' })]],
    ])('records the payment unmatched when %s', async (_label, documents) => {
      const context = createMockContext();
      (context.data.listDocuments as ReturnType<typeof vi.fn>).mockResolvedValue(documentsResult(documents));
      mockFetch.mockResolvedValueOnce(
        paymentsPage([molliePayment({ description: 'RE-2026-001', createdAt: hoursAgo(1) })])
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.allocated).toBe(0);
      expect(result.unmatched).toBe(1);
      expect(context.payments.create).toHaveBeenCalledWith(expect.objectContaining({ allocations: undefined }));
    });

    it('does not look up documents when matching is disabled', async () => {
      const context = createMockContext({ matchByInvoiceNumber: false });
      mockFetch.mockResolvedValueOnce(
        paymentsPage([molliePayment({ description: 'RE-2026-001', createdAt: hoursAgo(1) })])
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.unmatched).toBe(1);
      expect(context.data.listDocuments).not.toHaveBeenCalled();
    });

    it('does not record unmatched payments when recordUnmatchedPayments is false', async () => {
      const context = createMockContext({ recordUnmatchedPayments: false });
      mockFetch.mockResolvedValueOnce(paymentsPage([molliePayment({ createdAt: hoursAgo(1) })]));

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.skipped).toBe(1);
      expect(context.payments.create).not.toHaveBeenCalled();
      expect(context.state.set).toHaveBeenCalled();
    });

    it('counts a payment whose allocation failed as unmatched', async () => {
      const context = createMockContext();
      (context.data.listDocuments as ReturnType<typeof vi.fn>).mockResolvedValue(documentsResult([document()]));
      (context.payments.create as ReturnType<typeof vi.fn>).mockResolvedValue({
        paymentId: 'payment-1',
        duplicate: false,
        status: 'UNMATCHED',
        allocationError: 'Document not found.',
      });
      mockFetch.mockResolvedValueOnce(
        paymentsPage([molliePayment({ description: 'RE-2026-001', createdAt: hoursAgo(1) })])
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.allocated).toBe(0);
      expect(result.unmatched).toBe(1);
      expect(context.logger.warn).toHaveBeenCalled();
    });
  });

  describe('amounts', () => {
    it('passes the Mollie decimal string through and upper-cases the currency', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValueOnce(
        paymentsPage([
          molliePayment({ id: 'tr_eur', amount: { value: '1234.56', currency: 'eur' }, createdAt: hoursAgo(2) }),
          molliePayment({ id: 'tr_jpy', amount: { value: '1500', currency: 'JPY' }, createdAt: hoursAgo(1) }),
        ])
      );

      await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(context.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({ externalRef: 'mollie:payment:tr_eur', amount: '1234.56', currency: 'EUR' })
      );
      expect(context.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({ externalRef: 'mollie:payment:tr_jpy', amount: '1500', currency: 'JPY' })
      );
    });

    it('skips zero-amount payments', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValueOnce(
        paymentsPage([molliePayment({ amount: { value: '0.00', currency: 'EUR' }, createdAt: hoursAgo(1) })])
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.skipped).toBe(1);
      expect(context.payments.create).not.toHaveBeenCalled();
    });

    it('fails a payment with an unreadable amount', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValueOnce(
        paymentsPage([molliePayment({ amount: { value: '1,50', currency: 'EUR' }, createdAt: hoursAgo(1) })])
      );

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.failed).toBe(1);
      expect(result.failures[0]?.reason).toContain('no valid amount');
      expect(context.payments.create).not.toHaveBeenCalled();
    });
  });

  describe('errors', () => {
    it('fails the run on 401 without retrying or writing state', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValueOnce(errorResponse(401, 'Missing authentication, or failed to authenticate'));

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.error).toContain('status 401');
      expect(result.error).toContain('Missing authentication');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(context.state.set).not.toHaveBeenCalled();
      expect(context.payments.create).not.toHaveBeenCalled();
    });

    it('retries a 429 response', async () => {
      const context = createMockContext();
      mockFetch
        .mockResolvedValueOnce(errorResponse(429, 'You have exceeded the rate limit.'))
        .mockResolvedValueOnce(paymentsPage([molliePayment({ createdAt: hoursAgo(1) })]));

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.success).toBe(true);
      expect(result.recorded).toBe(1);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('fails gracefully when Mollie stays unavailable', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue(errorResponse(503, 'Service Unavailable'));

      const result = await syncMolliePayments(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.error).toContain('status 503');
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });
  });
});
