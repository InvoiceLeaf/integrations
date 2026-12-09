import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleInput } from '@invoiceleaf/integration-sdk';
import { syncGoCardlessPayments } from '../handlers/syncGoCardlessPayments.js';
import {
  confirmedEvent,
  createMockContext,
  errorResponse,
  eventsPage,
  jsonResponse,
  mockFetch,
  payment,
  requestedUrl,
} from './helpers.js';

const SCHEDULE_INPUT = { scheduledAt: '2026-12-09T00:00:00Z' } as ScheduleInput;

const MANDATE = { mandates: { id: 'MD001', links: { customer: 'CU001' } } };
const CUSTOMER = {
  customers: { id: 'CU001', given_name: 'Ada', family_name: 'Lovelace', company_name: null, email: 'ada@example.com' },
};

/**
 * Answer mandate and customer lookups, and hand out the queued event pages
 * for `/events` requests in order.
 */
function routeFetch(eventPages: object[], extra: Record<string, object> = {}): void {
  const pages = [...eventPages];
  mockFetch.mockImplementation(async (url: string) => {
    const path = url.replace(/^https:\/\/api(-sandbox)?\.gocardless\.com/, '');
    if (path.startsWith('/events')) {
      const page = pages.shift();
      if (!page) throw new Error(`Unexpected events request: ${url}`);
      return page;
    }
    for (const [prefix, response] of Object.entries(extra)) {
      if (path.startsWith(prefix)) return response;
    }
    if (path.startsWith('/mandates/')) return jsonResponse(MANDATE);
    if (path.startsWith('/customers/')) return jsonResponse(CUSTOMER);
    throw new Error(`Unexpected request: ${url}`);
  });
}

function eventsRequests(): string[] {
  return mockFetch.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('/events?'));
}

function invoice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  // Money fields arrive from the runtime as decimal strings.
  return {
    id: 'doc-42',
    invoiceId: 'INV-100',
    currency: { code: 'EUR' },
    accountingType: 'RECEIVABLE',
    documentStatus: 'SENT',
    paymentStatus: 'UNPAID',
    totalAmount: '119.00',
    amountDue: '119.00',
    ...overrides,
  };
}

function documentsResult(items: Array<Record<string, unknown>>): object {
  return { items, total: items.length, page: 1, limit: 10, hasMore: false };
}

describe('syncGoCardlessPayments', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('records a confirmed payment as an unmatched incoming payment with payer details', async () => {
    const context = createMockContext();
    routeFetch([
      eventsPage(
        [confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')],
        [payment({ reference: 'MEMBER-7', description: 'Monthly fee', metadata: { member: 'gold' } })]
      ),
    ]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.recorded).toBe(1);
    expect(result.unmatched).toBe(1);
    expect(result.allocated).toBe(0);
    expect(context.payments.create).toHaveBeenCalledWith({
      paymentDate: '2026-12-04',
      amount: '119.00',
      currency: 'EUR',
      direction: 'INCOMING',
      reference: 'GoCardless payment PM001',
      notes: [
        'Payer: Ada Lovelace (ada@example.com)',
        'Reference: MEMBER-7',
        'Description: Monthly fee',
        'member: gold',
        'Method: GoCardless (sepa_core)',
      ].join('\n'),
      externalRef: 'gocardless:payment:PM001',
      allocations: undefined,
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        system: 'gocardless',
        entity: 'payment',
        localId: 'payment-1',
        externalId: 'PM001',
        metadata: expect.objectContaining({ eventId: 'EV-PM001', status: 'confirmed', amount: '119.00' }),
      })
    );
    const url = eventsRequests()[0]!;
    expect(url).toContain('resource_type=payments');
    expect(url).toContain('action=confirmed');
    expect(url).toContain('include=payment');
    expect(url).toContain('created_at%5Bgte%5D=');
    expect(url).toContain('limit=500');
  });

  it('converts minor units and uses the charge date as payment date', async () => {
    const context = createMockContext();
    routeFetch([
      eventsPage(
        [confirmedEvent('PM001', '2026-12-05T08:00:00.000Z')],
        [payment({ amount: 5, currency: 'gbp', charge_date: '2026-12-03', status: 'paid_out' })]
      ),
    ]);

    await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: '0.05', currency: 'GBP', paymentDate: '2026-12-03' })
    );
  });

  it('allocates the payment when its reference is the invoice number of exactly one open invoice', async () => {
    const context = createMockContext();
    (context.data.listDocuments as ReturnType<typeof vi.fn>).mockResolvedValue(
      documentsResult([invoice(), invoice({ id: 'doc-43', invoiceId: 'INV-1000' })])
    );
    routeFetch([
      eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment({ reference: 'INV-100' })]),
    ]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.allocated).toBe(1);
    expect(result.unmatched).toBe(0);
    expect(context.data.listDocuments).toHaveBeenCalledWith({ search: 'INV-100', limit: 10 });
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ allocations: [{ documentId: 'doc-42', amount: '119.00' }] })
    );
  });

  it('finds the invoice number inside the description or metadata', async () => {
    const context = createMockContext();
    (context.data.listDocuments as ReturnType<typeof vi.fn>).mockImplementation(
      async (params: { search: string }) =>
        documentsResult(params.search === 'RE-2026-007' ? [invoice({ invoiceId: 'RE-2026-007' })] : [])
    );
    routeFetch([
      eventsPage(
        [confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')],
        [payment({ description: 'Payment for invoice #RE-2026-007, thanks', metadata: { order: 'A1' } })]
      ),
    ]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.allocated).toBe(1);
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ allocations: [{ documentId: 'doc-42', amount: '119.00' }] })
    );
  });

  it('leaves the payment unmatched when two open invoices carry the invoice number', async () => {
    const context = createMockContext();
    (context.data.listDocuments as ReturnType<typeof vi.fn>).mockResolvedValue(
      documentsResult([invoice(), invoice({ id: 'doc-77' })])
    );
    routeFetch([
      eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment({ reference: 'INV-100' })]),
    ]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.allocated).toBe(0);
    expect(result.unmatched).toBe(1);
    expect(context.payments.create).toHaveBeenCalledWith(expect.objectContaining({ allocations: undefined }));
  });

  it.each([
    ['another currency', { currency: { code: 'GBP' } }],
    ['already paid', { paymentStatus: 'PAID' }],
    ['nothing due (string amount)', { amountDue: '0.00' }],
    ['a supplier invoice', { accountingType: 'PAYABLE' }],
    ['cancelled', { documentStatus: 'CANCELLED' }],
  ])('does not allocate to an invoice that is %s', async (_label, overrides) => {
    const context = createMockContext();
    (context.data.listDocuments as ReturnType<typeof vi.fn>).mockResolvedValue(documentsResult([invoice(overrides)]));
    routeFetch([
      eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment({ reference: 'INV-100' })]),
    ]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.allocated).toBe(0);
    expect(result.unmatched).toBe(1);
  });

  it('allocates to a partially paid invoice whose amount due is a decimal string', async () => {
    const context = createMockContext();
    (context.data.listDocuments as ReturnType<typeof vi.fn>).mockResolvedValue(
      documentsResult([invoice({ paymentStatus: 'PARTIAL', amountDue: '19.00' })])
    );
    routeFetch([
      eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment({ reference: 'INV-100', amount: 1900 })]),
    ]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.allocated).toBe(1);
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: '19.00', allocations: [{ documentId: 'doc-42', amount: '19.00' }] })
    );
  });

  it('does not look up invoices when invoice number matching is disabled', async () => {
    const context = createMockContext({ matchInvoiceNumbers: false });
    routeFetch([
      eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment({ reference: 'INV-100' })]),
    ]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.unmatched).toBe(1);
    expect(context.data.listDocuments).not.toHaveBeenCalled();
  });

  it('skips unmatched payments when recording them is disabled', async () => {
    const context = createMockContext({ recordUnmatchedPayments: false });
    routeFetch([eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment()])]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.skipped).toBe(1);
    expect(context.payments.create).not.toHaveBeenCalled();
  });

  it('skips a payment that failed late or was charged back after confirmation', async () => {
    const context = createMockContext();
    routeFetch([
      eventsPage(
        [
          confirmedEvent('PM002', '2026-12-04T09:00:00.000Z'),
          confirmedEvent('PM001', '2026-12-04T08:00:00.000Z'),
        ],
        [payment({ id: 'PM001', status: 'failed' }), payment({ id: 'PM002', status: 'charged_back' })]
      ),
    ]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.skipped).toBe(2);
    expect(context.payments.create).not.toHaveBeenCalled();
    // Both events were handled, so the checkpoint moves past them.
    expect(context.state.set).toHaveBeenCalledWith('gocardless:paymentEventsLastSyncAt', {
      lastEventCreatedAt: '2026-12-04T09:00:00.000Z',
    });
  });

  it('notes an amount already refunded without deducting it', async () => {
    const context = createMockContext();
    routeFetch([
      eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment({ amount_refunded: 1900 })]),
    ]);

    await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    const input = (context.payments.create as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      amount: string;
      notes: string;
    };
    expect(input.amount).toBe('119.00');
    expect(input.notes).toContain('Refunded in GoCardless: 19.00 EUR (not deducted here)');
  });

  it('fetches the payment when the event response does not embed it', async () => {
    const context = createMockContext();
    routeFetch([eventsPage([confirmedEvent('PM009', '2026-12-04T08:00:00.000Z')], [])], {
      '/payments/PM009': jsonResponse({ payments: payment({ id: 'PM009', amount: 2500 }) }),
    });

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.recorded).toBe(1);
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: '25.00', externalRef: 'gocardless:payment:PM009' })
    );
  });

  it('records the payment without payer details when the customer lookup fails', async () => {
    const context = createMockContext();
    routeFetch([eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment()])], {
      '/mandates/': errorResponse(403, 'Forbidden', 'insufficient_permissions'),
    });

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.recorded).toBe(1);
    expect(context.logger.warn).toHaveBeenCalled();
    const input = (context.payments.create as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { notes: string };
    expect(input.notes).not.toContain('Payer:');
  });

  it('looks up the payer once per mandate', async () => {
    const context = createMockContext();
    routeFetch([
      eventsPage(
        [
          confirmedEvent('PM002', '2026-12-04T09:00:00.000Z'),
          confirmedEvent('PM001', '2026-12-04T08:00:00.000Z'),
        ],
        [payment({ id: 'PM001' }), payment({ id: 'PM002' })]
      ),
    ]);

    await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    const mandateCalls = mockFetch.mock.calls.filter((call) => String(call[0]).includes('/mandates/'));
    expect(mandateCalls).toHaveLength(1);
    expect(context.payments.create).toHaveBeenCalledTimes(2);
  });

  it('skips payments already recorded via mapping without calling GoCardless again', async () => {
    const context = createMockContext();
    (context.mappings.findByExternal as ReturnType<typeof vi.fn>).mockResolvedValue({
      system: 'gocardless',
      entity: 'payment',
      localId: 'payment-9',
      externalId: 'PM001',
    });
    routeFetch([eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment()])]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.skipped).toBe(1);
    expect(context.payments.create).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('resumes from the stored checkpoint and does not record a payment twice on a re-run', async () => {
    const context = createMockContext();
    const recorded = new Map<string, string>();
    (context.mappings.upsert as ReturnType<typeof vi.fn>).mockImplementation(
      async (input: { externalId: string; localId: string }) => {
        recorded.set(input.externalId, input.localId);
      }
    );
    (context.mappings.findByExternal as ReturnType<typeof vi.fn>).mockImplementation(
      async (input: { externalId: string }) =>
        recorded.has(input.externalId)
          ? { system: 'gocardless', entity: 'payment', localId: recorded.get(input.externalId), externalId: input.externalId }
          : null
    );
    let state: unknown = null;
    (context.state.get as ReturnType<typeof vi.fn>).mockImplementation(async () => state);
    (context.state.set as ReturnType<typeof vi.fn>).mockImplementation(async (_key: string, value: unknown) => {
      state = value;
    });

    const page = () => eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment()]);
    routeFetch([page(), page()]);

    const first = await syncGoCardlessPayments(SCHEDULE_INPUT, context);
    const second = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(first.recorded).toBe(1);
    expect(first.checkpointUpdated).toBe(true);
    expect(second.recorded).toBe(0);
    expect(second.skipped).toBe(1);
    expect(second.checkpointUpdated).toBe(false);
    expect(context.payments.create).toHaveBeenCalledTimes(1);
    const secondUrl = eventsRequests()[1]!;
    expect(secondUrl).toContain(`created_at%5Bgte%5D=${encodeURIComponent('2026-12-04T08:00:00.000Z')}`);
  });

  it('pages through older events and processes the oldest ones first up to the run limit', async () => {
    const context = createMockContext({ maxPaymentsPerRun: 3 });
    const base = Date.parse('2026-12-01T00:00:00.000Z');
    const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
    // Page 1 holds the 500 newest events (minutes 1000..1499, newest first);
    // page 2 the four oldest (minutes 0..3).
    const newest = Array.from({ length: 500 }, (_, i) => confirmedEvent(`PMN${i}`, at(1499 - i)));
    const oldest = [3, 2, 1, 0].map((minute) => confirmedEvent(`PMO${minute}`, at(minute)));
    routeFetch([
      eventsPage(newest, newest.map((event) => payment({ id: (event.links as { payment: string }).payment })), 'EV-PMN499'),
      eventsPage(oldest, oldest.map((event) => payment({ id: (event.links as { payment: string }).payment }))),
    ]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(eventsRequests()).toHaveLength(2);
    expect(eventsRequests()[1]).toContain('after=EV-PMN499');
    expect(result.processed).toBe(3);
    const refs = (context.payments.create as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => (call[0] as { externalRef: string }).externalRef
    );
    expect(refs).toEqual(['gocardless:payment:PMO0', 'gocardless:payment:PMO1', 'gocardless:payment:PMO2']);
    expect(context.state.set).toHaveBeenCalledWith('gocardless:paymentEventsLastSyncAt', {
      lastEventCreatedAt: at(2),
    });
  });

  it('advances the checkpoint only up to the last payment before a failure', async () => {
    const context = createMockContext();
    (context.payments.create as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ paymentId: 'payment-1', duplicate: false, status: 'UNMATCHED' })
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ paymentId: 'payment-3', duplicate: false, status: 'UNMATCHED' });
    routeFetch([
      eventsPage(
        [
          confirmedEvent('PM003', '2026-12-04T10:00:00.000Z'),
          confirmedEvent('PM002', '2026-12-04T09:00:00.000Z'),
          confirmedEvent('PM001', '2026-12-04T08:00:00.000Z'),
        ],
        [payment({ id: 'PM001' }), payment({ id: 'PM002' }), payment({ id: 'PM003' })]
      ),
    ]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.failed).toBe(1);
    expect(result.recorded).toBe(2);
    expect(result.failures).toEqual([{ externalId: 'PM002', reason: 'boom' }]);
    expect(context.state.set).toHaveBeenCalledWith('gocardless:paymentEventsLastSyncAt', {
      lastEventCreatedAt: '2026-12-04T08:00:00.000Z',
    });
  });

  it('does not move the checkpoint when the first payment fails', async () => {
    const context = createMockContext();
    (context.payments.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom'));
    routeFetch([eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment()])]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.failed).toBe(1);
    expect(result.checkpointUpdated).toBe(false);
    expect(context.state.set).not.toHaveBeenCalled();
  });

  it('fails the run with a clear message when the token is rejected', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValue(errorResponse(401, 'Invalid token', 'unauthorized'));

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe('GoCardless rejected the access token: Invalid token (unauthorized)');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(context.state.set).not.toHaveBeenCalled();
  });

  it.each([429, 503])('retries the events request after a %s response', async (status) => {
    const context = createMockContext();
    const failure = errorResponse(status, 'Try again', status === 429 ? 'rate_limit_exceeded' : 'internal_server_error');
    routeFetch([failure, eventsPage([confirmedEvent('PM001', '2026-12-04T08:00:00.000Z')], [payment()])]);

    const result = await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.recorded).toBe(1);
    expect(eventsRequests()).toHaveLength(2);
  });

  it('starts from the configured lookback when no checkpoint exists', async () => {
    const context = createMockContext({ initialSyncLookbackDays: 7 });
    routeFetch([eventsPage([], [])]);
    const before = Date.now();

    await syncGoCardlessPayments(SCHEDULE_INPUT, context);

    const match = /created_at%5Bgte%5D=([^&]+)/.exec(requestedUrl(0));
    const since = Date.parse(decodeURIComponent(match![1]!));
    expect(before - since).toBeGreaterThanOrEqual(7 * 24 * 3600 * 1000 - 1000);
    expect(before - since).toBeLessThan(7 * 24 * 3600 * 1000 + 1000);
  });
});
