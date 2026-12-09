import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationContext, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { pullInvoicesFromHolded } from '../handlers/pullInvoicesFromHolded.js';
import type { HoldedIntegrationConfig } from '../types.js';
import {
  createMockContext,
  fakeResponse,
  fetchedUrls,
  holdedPage,
  jsonResponse,
  mockFetch,
  problemResponse,
  routeFetch,
} from './helpers.js';

const SCHEDULE_INPUT: ScheduleInput = { scheduledTime: '2026-12-09T10:50:00Z' };
const PDF_BASE64 = 'JVBERi0xLjcKaG9sZGVk';
const LIST = '/api/v2/invoices?';
const STATE_KEY = 'holded:invoiceSync';
const HOUR = 3600 * 1000;

/** The date `offset` days from today, as YYYY-MM-DD. */
function day(offset: number): string {
  return new Date(Date.now() + offset * 86400 * 1000).toISOString().slice(0, 10);
}

const CONTACT = {
  id: 'c1',
  name: 'Acme Servicios SL',
  trade_name: 'Acme',
  code: 'B12345678',
  vat_number: 'ESB12345678',
  email: 'facturas@acme.test',
  phone: null,
  mobile: '+34 600 000 000',
  website: 'https://acme.test',
  bill_address: {
    address: 'Calle Mayor 1',
    city: 'Madrid',
    postal_code: '28013',
    province: 'Madrid',
    country: 'España',
    country_code: 'es',
  },
};

/**
 * 2 x 50.00 at 21% plus 1 x 90.00 less 10% at 4%: subtotal 190.00,
 * discount 9.00, net 181.00, tax 21.00 + 3.24 = 24.24, total 205.24.
 */
function invoice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'inv1',
    document_number: 'F2026-001',
    contact_id: 'c1',
    contact_name: 'Acme Servicios SL',
    date: day(-10),
    due_date: day(20),
    subtotal: '190.00',
    discount: '9.00',
    tax: '24.24',
    total: '205.24',
    currency: 'eur',
    currency_change: '1',
    status: 'pending',
    lines: [
      {
        name: 'Consultoría',
        description: 'Noviembre',
        price: '50.00',
        units: '2',
        discount: '0',
        tax: '21',
        taxes: ['s_iva_21'],
        retention: '0',
        supplied: false,
      },
      {
        name: 'Libro',
        description: '',
        price: '90.00',
        units: '1',
        discount: '10',
        tax: '4',
        taxes: ['s_iva_4'],
        retention: '0',
        supplied: false,
      },
    ],
    payments_total: '0',
    payments_pending: '205.24',
    ...overrides,
  };
}

/** The single invoice endpoint adds the payment breakdown. */
function detail(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return invoice({
    status: 'completed',
    payments_total: '205.24',
    payments_pending: '0',
    payments_detail: [{ id: 'pay1', amount: '205.24', date: day(-3), bank_id: 'b1' }],
    ...overrides,
  });
}

/**
 * Routes are matched in order, so the PDF route comes before any single
 * invoice route in `extra`. Entries in `extra` with a default key replace it.
 */
function standardRoutes(
  invoices: object[] | object,
  extra: Record<string, object | object[]> = {}
): void {
  routeFetch({
    [LIST]: Array.isArray(invoices) ? holdedPage(invoices) : invoices,
    '/pdf': fakeResponse(PDF_BASE64),
    '/api/v2/contacts/': jsonResponse(CONTACT),
    ...extra,
  });
}

/** Answers `findByExternal` from a list of existing mappings. */
function withMappings(
  context: IntegrationContext<HoldedIntegrationConfig>,
  mappings: Array<{ entity: string; externalId: string; localId: string; metadata?: Record<string, unknown> }>
): void {
  (context.mappings.findByExternal as ReturnType<typeof vi.fn>).mockImplementation(
    async (input: { entity: string; externalId: string }) => {
      const found = mappings.find((m) => m.entity === input.entity && m.externalId === input.externalId);
      return found ? { system: 'holded', ...found } : null;
    }
  );
}

function withState(context: IntegrationContext<HoldedIntegrationConfig>, state: object): void {
  (context.state.get as ReturnType<typeof vi.fn>).mockResolvedValue(state);
}

function listCalls(): URLSearchParams[] {
  return fetchedUrls()
    .filter((url) => url.includes(LIST))
    .map((url) => new URLSearchParams(url.slice(url.indexOf('?') + 1)));
}

function savedState(context: IntegrationContext<HoldedIntegrationConfig>): { fromDate?: string; lastRunAt?: number } {
  const calls = (context.state.set as ReturnType<typeof vi.fn>).mock.calls;
  return calls[calls.length - 1]![1];
}

function structuredInput(context: IntegrationContext<HoldedIntegrationConfig>, index = 0) {
  return (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls[index]![0];
}

describe('pullInvoicesFromHolded', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('imports an approved invoice as a fully structured receivable document', async () => {
    const context = createMockContext();
    standardRoutes([invoice()]);

    const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    expect(result.message).toBe('Imported 1 Holded invoice(s) and recorded 0 payment(s).');
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith({
      source: 'holded',
      externalRef: 'holded:invoice:inv1',
      description: 'Imported from Holded invoice F2026-001',
      invoiceId: 'F2026-001',
      invoiceDate: day(-10),
      dueDate: day(20),
      currency: 'EUR',
      accountingType: 'RECEIVABLE',
      receiverId: 'company-new-1',
      netAmount: '181.00',
      taxAmount: '24.24',
      totalAmount: '205.24',
      amountDue: '205.24',
      lineItems: [
        {
          name: 'Consultoría',
          quantity: 2,
          unitAmount: '50',
          taxPercentage: 21,
          netAmount: '100.00',
          taxAmount: '21.00',
          totalAmount: '121.00',
        },
        {
          name: 'Libro',
          quantity: 1,
          unitAmount: '90',
          taxPercentage: 4,
          netAmount: '81.00',
          taxAmount: '3.24',
          totalAmount: '84.24',
        },
      ],
      taxItems: [
        { taxPercentage: 21, netAmount: '100.00', taxAmount: '21.00' },
        { taxPercentage: 4, netAmount: '81.00', taxAmount: '3.24' },
      ],
      fileName: 'F2026-001.pdf',
      contentType: 'application/pdf',
      contentBase64: PDF_BASE64,
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: 'invoice',
        externalId: 'inv1',
        localId: 'imported-doc-1',
        metadata: expect.objectContaining({ paymentsTotal: '0' }),
      })
    );
    expect(context.data.patchDocumentIntegrationMeta).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: 'imported-doc-1', system: 'holded', status: 'synced' })
    );
    // An unpaid invoice needs no single-invoice read: list, contact, PDF.
    expect(fetchedUrls()).toEqual([
      expect.stringContaining(LIST),
      'https://api.holded.com/api/v2/contacts/c1',
      'https://api.holded.com/api/v2/invoices/inv1/pdf',
    ]);
    const params = listCalls()[0]!;
    expect(params.get('approval_status')).toBe('approved');
    expect(params.get('start_date')).toBe(day(-90));
    expect(params.get('sort')).toBe('date');
    expect(params.get('limit')).toBe('100');
  });

  it('creates the customer from the Holded contact', async () => {
    const context = createMockContext();
    standardRoutes([invoice()]);

    await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(context.data.listCompanies).toHaveBeenCalledWith({ query: 'facturas@acme.test', limit: 10 });
    expect(context.data.createCompany).toHaveBeenCalledWith({
      name: 'Acme Servicios SL',
      email: 'facturas@acme.test',
      phone: '+34 600 000 000',
      url: 'https://acme.test',
      street: 'Calle Mayor 1',
      zip: '28013',
      city: 'Madrid',
      state: 'Madrid',
      countryIso: 'ES',
      vatId: 'ESB12345678',
      taxNumber: 'B12345678',
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'company', externalId: 'c1', localId: 'company-new-1' })
    );
  });

  it('reuses the company mapped to the Holded contact without reading the contact', async () => {
    const context = createMockContext();
    withMappings(context, [{ entity: 'company', externalId: 'c1', localId: 'company-77' }]);
    standardRoutes([invoice()]);

    await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(context.data.createCompany).not.toHaveBeenCalled();
    expect(fetchedUrls().some((url) => url.includes('/contacts/'))).toBe(false);
    expect(structuredInput(context).receiverId).toBe('company-77');
  });

  it('names the company after the invoice when the contact was deleted', async () => {
    const context = createMockContext();
    standardRoutes([invoice()], { '/api/v2/contacts/': problemResponse(404, 'Not Found') });

    const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(1);
    expect(context.data.createCompany).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Acme Servicios SL', email: undefined, vatId: undefined })
    );
  });

  it('imports the invoice without a file when the PDF download fails', async () => {
    const context = createMockContext();
    standardRoutes([invoice()], { '/pdf': problemResponse(404, 'Not Found', 'Invoice not found') });

    const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    const input = structuredInput(context);
    expect(input.contentBase64).toBeUndefined();
    expect(input.fileName).toBeUndefined();
    expect(context.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('PDF download failed'),
      expect.objectContaining({ invoiceId: 'inv1' })
    );
  });

  it('does not download the PDF when attaching it is turned off', async () => {
    const context = createMockContext({ attachInvoicePdf: false });
    standardRoutes([invoice()]);

    await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(fetchedUrls().some((url) => url.endsWith('/pdf'))).toBe(false);
    expect(structuredInput(context).contentBase64).toBeUndefined();
  });

  it('skips cancelled and failed invoices', async () => {
    const context = createMockContext();
    standardRoutes([
      invoice({ id: 'cancelled', status: 'cancelled' }),
      invoice({ id: 'failed', status: 'failed' }),
    ]);

    const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(0);
    expect(result.skipped).toBe(2);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(fetchedUrls()).toHaveLength(1);
  });

  it('does not import an invoice twice or read it again while nothing was paid', async () => {
    const context = createMockContext();
    withMappings(context, [
      { entity: 'invoice', externalId: 'inv1', localId: 'doc-1', metadata: { paymentsTotal: '0' } },
    ]);
    standardRoutes([invoice()]);

    const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(0);
    expect(result.skipped).toBe(1);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(fetchedUrls()).toHaveLength(1);
  });

  it('records the payments of an invoice paid when it is imported', async () => {
    const context = createMockContext();
    standardRoutes([invoice({ status: 'completed', payments_total: '205.24', payments_pending: '0' })], {
      '/pdf': fakeResponse(PDF_BASE64),
      '/api/v2/invoices/inv1': jsonResponse(detail()),
    });

    const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(1);
    expect(result.paymentsRecorded).toBe(1);
    expect(structuredInput(context).amountDue).toBe('0.00');
    expect(context.payments.create).toHaveBeenCalledWith({
      paymentDate: day(-3),
      amount: '205.24',
      currency: 'EUR',
      direction: 'INCOMING',
      reference: 'Holded payment for invoice F2026-001',
      externalRef: 'holded:payment:pay1',
      allocations: [{ documentId: 'imported-doc-1', amount: '205.24' }],
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'payment', externalId: 'pay1', localId: 'payment-1' })
    );
    // Mapped as unpaid first, then with the paid amount once the payments are recorded.
    const invoiceUpserts = (context.mappings.upsert as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => call[0])
      .filter((input) => input.entity === 'invoice');
    expect(invoiceUpserts.map((input) => input.metadata.paymentsTotal)).toEqual(['0', '205.24']);
  });

  it('records a payment added later, once, and only the new one', async () => {
    const context = createMockContext();
    withMappings(context, [
      { entity: 'invoice', externalId: 'inv1', localId: 'doc-55', metadata: { paymentsTotal: '100.00' } },
      { entity: 'payment', externalId: 'pay1', localId: 'payment-old' },
    ]);
    standardRoutes([invoice({ status: 'completed', payments_total: '205.24', payments_pending: '0' })], {
      '/api/v2/invoices/inv1': jsonResponse(
        detail({
          payments_detail: [
            { id: 'pay1', amount: '100.00', date: day(-8) },
            { id: 'pay2', amount: '105.24', date: day(-1) },
          ],
        })
      ),
    });

    const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(0);
    expect(result.paymentsRecorded).toBe(1);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(context.payments.create).toHaveBeenCalledTimes(1);
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: '105.24',
        externalRef: 'holded:payment:pay2',
        allocations: [{ documentId: 'doc-55', amount: '105.24' }],
      })
    );
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'invoice', localId: 'doc-55', metadata: expect.objectContaining({ paymentsTotal: '205.24' }) })
    );
  });

  it('does not record payments of an invoice in another currency than the account', async () => {
    const context = createMockContext();
    standardRoutes([
      invoice({ currency: 'USD', currency_change: '1.08', status: 'completed', payments_total: '205.24', payments_pending: '0' }),
    ]);

    const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(1);
    expect(result.paymentsRecorded).toBe(0);
    expect(context.payments.create).not.toHaveBeenCalled();
    expect(fetchedUrls().some((url) => url.endsWith('/invoices/inv1'))).toBe(false);
    expect(structuredInput(context).currency).toBe('USD');
  });

  it('follows the cursor to the next page', async () => {
    const context = createMockContext({ attachInvoicePdf: false });
    routeFetch({
      [LIST]: [holdedPage([invoice({ id: 'a' })], 'cursor-2'), holdedPage([invoice({ id: 'b' })])],
      '/api/v2/contacts/': jsonResponse(CONTACT),
    });

    const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(2);
    const calls = listCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.get('cursor')).toBeNull();
    expect(calls[1]!.get('cursor')).toBe('cursor-2');
    expect(calls[1]!.get('start_date')).toBe(day(-90));
  });

  describe('sync interval and window', () => {
    it('does nothing until the sync interval has passed', async () => {
      const context = createMockContext();
      withState(context, { fromDate: day(-30), lastRunAt: Date.now() - 2 * HOUR });

      const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(result.success).toBe(true);
      expect(result.notDue).toBe(true);
      expect(result.message).toBe('Not due yet: the last Holded import ran less than 6 hour(s) ago.');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(context.credentials.getApiKey).not.toHaveBeenCalled();
      expect(context.state.set).not.toHaveBeenCalled();
    });

    it('runs a few minutes early and with a shorter configured interval', async () => {
      const context = createMockContext({ syncIntervalHours: 1 });
      withState(context, { fromDate: day(-30), lastRunAt: Date.now() - 55 * 60 * 1000 });
      standardRoutes([]);

      const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(result.notDue).toBe(false);
      expect(listCalls()).toHaveLength(1);
    });

    it('records the run before the first Holded request', async () => {
      const context = createMockContext();
      const order: string[] = [];
      (context.state.set as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        order.push('state');
      });
      mockFetch.mockImplementation(async () => {
        order.push('fetch');
        return holdedPage([]);
      });

      await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(order).toEqual(['state', 'fetch', 'state']);
      const first = (context.state.set as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(first[0]).toBe(STATE_KEY);
      expect(first[1].fromDate).toBe(day(-90));
      expect(first[1].lastRunAt).toBeGreaterThan(Date.now() - 60 * 1000);
    });

    it('ends the run without calling Holded when the state cannot be read', async () => {
      const context = createMockContext();
      (context.state.get as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('state unavailable'));

      const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.error).toBe('state unavailable');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('uses the lookback window on the first run and the stored date afterwards', async () => {
      const context = createMockContext({ initialSyncLookbackDays: 7 });
      standardRoutes([]);

      const first = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(listCalls()[0]!.get('start_date')).toBe(day(-7));
      // Never further back than the first run went.
      expect(first.nextFromDate).toBe(day(-7));

      mockFetch.mockClear();
      withState(context, { fromDate: day(-45), lastRunAt: Date.now() - 7 * HOUR });
      await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(listCalls()[0]!.get('start_date')).toBe(day(-45));
    });

    it('moves the window up to the last 30 days once everything is imported and paid', async () => {
      const context = createMockContext({ attachInvoicePdf: false });
      standardRoutes(
        [
          invoice({ id: 'old', date: day(-80), status: 'completed', payments_total: '205.24', payments_pending: '0' }),
          invoice({ id: 'cancelled', date: day(-50), status: 'cancelled' }),
        ],
        { '/api/v2/invoices/old': jsonResponse(detail({ id: 'old', date: day(-80) })) }
      );

      const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(result.nextFromDate).toBe(day(-30));
      expect(savedState(context).fromDate).toBe(day(-30));
    });

    it('keeps the window open at the oldest unpaid invoice, up to a year back', async () => {
      const context = createMockContext({ attachInvoicePdf: false, initialSyncLookbackDays: 500 });
      standardRoutes([
        invoice({ id: 'ancient', date: day(-400) }),
        invoice({ id: 'unpaid', date: day(-60) }),
        invoice({ id: 'partial', date: day(-40), status: 'partial', payments_total: '0', payments_pending: '105.24' }),
      ]);

      const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(result.imported).toBe(3);
      expect(result.nextFromDate).toBe(day(-60));
    });

    it('keeps the window at an invoice that failed so the next run retries it', async () => {
      const context = createMockContext({ attachInvoicePdf: false });
      (context.data.createStructuredDocument as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({ documentId: 'doc-a', duplicate: false })
        .mockRejectedValueOnce(new Error('storage unavailable'))
        .mockResolvedValueOnce({ documentId: 'doc-c', duplicate: false });
      standardRoutes([
        invoice({ id: 'a', date: day(-70), status: 'completed', payments_total: '0', payments_pending: '0' }),
        invoice({ id: 'b', date: day(-65), status: 'completed', payments_total: '0', payments_pending: '0' }),
        invoice({ id: 'c', date: day(-60), status: 'completed', payments_total: '0', payments_pending: '0' }),
      ]);

      const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.imported).toBe(2);
      expect(result.failed).toBe(1);
      expect(result.failures).toEqual([{ externalId: 'b', reason: 'storage unavailable' }]);
      expect(result.nextFromDate).toBe(day(-65));
    });

    it('stops at the request budget and continues from the first invoice left', async () => {
      const context = createMockContext();
      const invoices = Array.from({ length: 30 }, (_, i) =>
        invoice({ id: `inv${i}`, date: day(-60 + i), status: 'completed', payments_total: '0', payments_pending: '0' })
      );
      standardRoutes(invoices);

      const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      // One list request, then two per invoice (contact and PDF) while at least three are left.
      expect(mockFetch.mock.calls.length).toBeLessThanOrEqual(40);
      expect(result.imported).toBe(19);
      expect(result.deferred).toBe(11);
      expect(result.success).toBe(true);
      expect(result.message).toBe(
        'Imported 19 Holded invoice(s) and recorded 0 payment(s). 11 invoice(s) are left for the next run.'
      );
      expect(result.nextFromDate).toBe(day(-60 + 19));
    });
  });

  describe('errors', () => {
    it('fails the run on 401 and keeps the window', async () => {
      const context = createMockContext();
      withState(context, { fromDate: day(-45), lastRunAt: Date.now() - 7 * HOUR });
      routeFetch({ [LIST]: problemResponse(401, 'Unauthorized', 'Invalid or missing API key') });

      const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Holded API request failed with status 401: Invalid or missing API key');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(savedState(context).fromDate).toBe(day(-45));
    });

    it('retries the invoice list after a 429', async () => {
      const context = createMockContext();
      routeFetch({
        [LIST]: [problemResponse(429, 'Rate limit exceeded', 'Retry in 60 seconds.'), holdedPage([invoice()])],
        '/pdf': fakeResponse(PDF_BASE64),
        '/api/v2/contacts/': jsonResponse(CONTACT),
      });

      const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(result.success).toBe(true);
      expect(result.imported).toBe(1);
      expect(listCalls()).toHaveLength(2);
    });

    it('stops calling Holded for the run when the rate limit persists', async () => {
      const context = createMockContext();
      standardRoutes(
        [invoice({ id: 'a', date: day(-50) }), invoice({ id: 'b', date: day(-45) }), invoice({ id: 'c', date: day(-40) })],
        { '/api/v2/contacts/': problemResponse(429, 'Rate limit exceeded', 'You have reached the monthly limit.') }
      );

      const result = await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.failed).toBe(1);
      expect(result.deferred).toBe(2);
      expect(result.failures[0]!.reason).toBe(
        'Holded API request failed with status 429: You have reached the monthly limit.'
      );
      // The list, then three attempts for the first contact, nothing after.
      expect(mockFetch).toHaveBeenCalledTimes(4);
      expect(result.nextFromDate).toBe(day(-50));
    });
  });

  describe('amounts and taxes', () => {
    it('leaves line amounts and the tax breakdown out when the tax includes withholding', async () => {
      const context = createMockContext();
      // 1000.00 at 21% VAT less 15% withholding: Holded's tax total is not the VAT here.
      standardRoutes([
        invoice({
          subtotal: '1000.00',
          discount: '0',
          tax: '60.00',
          total: '1060.00',
          payments_pending: '1060.00',
          lines: [{ name: 'Diseño web', price: '1000.00', units: '1', discount: '0', tax: '21', taxes: ['s_iva_21'], retention: '15' }],
        }),
      ]);

      await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      const input = structuredInput(context);
      expect(input.netAmount).toBe('1000.00');
      expect(input.taxAmount).toBe('60.00');
      expect(input.totalAmount).toBe('1060.00');
      expect(input.taxItems).toBeUndefined();
      expect(input.lineItems).toEqual([
        {
          name: 'Diseño web',
          quantity: 1,
          unitAmount: '1000',
          taxPercentage: 21,
          netAmount: '1000.00',
          taxAmount: undefined,
          totalAmount: undefined,
        },
      ]);
    });

    it('leaves the rate out for a line with several taxes', async () => {
      const context = createMockContext();
      // 21% VAT plus 5.2% equivalence surcharge.
      standardRoutes([
        invoice({
          subtotal: '100.00',
          discount: '0',
          tax: '26.20',
          total: '126.20',
          lines: [{ name: 'Género', price: '100', units: '1', tax: '21', taxes: ['s_iva_21', 's_rec_52'] }],
        }),
      ]);

      await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      const input = structuredInput(context);
      expect(input.taxItems).toBeUndefined();
      expect(input.lineItems[0].taxPercentage).toBeUndefined();
      expect(input.lineItems[0].netAmount).toBe('100.00');
      expect(input.taxAmount).toBe('26.20');
    });

    it('treats supply expense lines as untaxed', async () => {
      const context = createMockContext();
      standardRoutes([
        invoice({
          subtotal: '150.00',
          discount: '0',
          tax: '21.00',
          total: '171.00',
          lines: [
            { name: 'Servicio', price: '100', units: '1', tax: '21', taxes: ['s_iva_21'] },
            { name: 'Tasas pagadas', price: '50', units: '1', tax: '21', taxes: [], supplied: true },
          ],
        }),
      ]);

      await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      const input = structuredInput(context);
      expect(input.lineItems[1]).toEqual(
        expect.objectContaining({ taxPercentage: 0, netAmount: '50.00', taxAmount: '0.00', totalAmount: '50.00' })
      );
      expect(input.taxItems).toEqual([{ taxPercentage: 21, netAmount: '100.00', taxAmount: '21.00' }]);
    });

    it('leaves line amounts out when they do not add up to the invoice', async () => {
      const context = createMockContext();
      standardRoutes([invoice({ subtotal: '200.00', total: '214.24' })]);

      await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      const input = structuredInput(context);
      expect(input.netAmount).toBe('191.00');
      expect(input.lineItems[0].netAmount).toBeUndefined();
      expect(input.lineItems[0].taxPercentage).toBe(21);
      expect(input.taxItems).toBeUndefined();
    });

    it('marks an untaxed invoice with 0% lines and no tax items', async () => {
      const context = createMockContext();
      standardRoutes([
        invoice({
          subtotal: '500.00',
          discount: '0',
          tax: '0.00',
          total: '500.00',
          lines: [{ name: 'Exportación', price: '250', units: '2', tax: '0', taxes: [] }],
        }),
      ]);

      await pullInvoicesFromHolded(SCHEDULE_INPUT, context);

      const input = structuredInput(context);
      expect(input.taxItems).toBeUndefined();
      expect(input.lineItems[0]).toEqual(
        expect.objectContaining({ taxPercentage: 0, netAmount: '500.00', taxAmount: '0.00', totalAmount: '500.00' })
      );
    });
  });
});
