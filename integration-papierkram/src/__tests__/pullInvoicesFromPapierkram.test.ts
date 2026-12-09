import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleInput } from '@invoiceleaf/integration-sdk';
import { pullInvoicesFromPapierkram } from '../handlers/pullInvoicesFromPapierkram.js';
import {
  createMockContext,
  fakeResponse,
  fetchUrl,
  invoiceList,
  jsonResponse,
  mockFetch,
  useMappingStore,
} from './helpers.js';

const SCHEDULE_INPUT = { scheduledAt: '2026-12-09T10:20:00Z' } as ScheduleInput;
const PDF_BASE64 = 'JVBERi0xLjQgZmFrZQ==';

function listed(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'invoice',
    id: 501,
    name: 'Website relaunch',
    description: null,
    document_date: '2026-11-20',
    due_date: '2026-12-04',
    invoice_no: 'RE-2026-001',
    paid_at_date: null,
    gross: false,
    state: 'unpaid',
    record_state: 'active',
    total_net: 300,
    total_vat: 45,
    total_gross: 345,
    down_payment_total_gross: 0,
    outstanding_amount: '345.0',
    billing: {
      company: 'Mustermann GmbH',
      email: 'buchhaltung@mustermann.test',
      ust_idnr: 'DE123456789',
      street: 'Dotzheimer Str. 36',
      zip: '65185',
      city: 'Wiesbaden',
      country: 'Deutschland',
    },
    ...overrides,
  };
}

function detail(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...listed(),
    customer: { type: 'company', id: 3214, name: 'Mustermann GmbH', contact_type: 'customer' },
    document_charges: [],
    line_items: [
      { type_of: 'group', name: 'Leistungen', description: null },
      {
        type_of: 'position',
        name: 'Webdesign',
        quantity: 2,
        unit: 'Stunde',
        price: 100,
        price_gross: 0,
        vat_rate: '19%',
        total_net: 200,
        total_vat: 38,
        total_gross: 238,
      },
      {
        type_of: 'position',
        name: 'Fachbuch',
        quantity: 1,
        unit: 'Stück',
        price: 100,
        price_gross: 0,
        vat_rate: '7%',
        total_net: 100,
        total_vat: 7,
        total_gross: 107,
      },
    ],
    ...overrides,
  };
}

interface Routes {
  list?: (url: string) => object;
  detail?: (id: number) => object;
  pdf?: (id: number) => object;
}

/** Answer fetch calls by endpoint instead of by call order. */
function serve(routes: Routes): void {
  mockFetch.mockImplementation(async (url: string) => {
    const path = new URL(url).pathname;
    let match = /\/income\/invoices\/(\d+)\/pdf$/.exec(path);
    if (match) {
      return routes.pdf ? routes.pdf(Number(match[1])) : fakeResponse(PDF_BASE64);
    }
    match = /\/income\/invoices\/(\d+)$/.exec(path);
    if (match && routes.detail) {
      return routes.detail(Number(match[1]));
    }
    if (path.endsWith('/income/invoices') && routes.list) {
      return routes.list(url);
    }
    throw new Error(`Unexpected request ${url}`);
  });
}

function calls(pattern: RegExp): string[] {
  return mockFetch.mock.calls.map((call) => String(call[0])).filter((url) => pattern.test(new URL(url).pathname));
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

describe('pullInvoicesFromPapierkram', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('imports an issued invoice as a fully structured document', async () => {
    const context = createMockContext();
    serve({ list: () => invoiceList([listed()]), detail: () => jsonResponse(detail()) });

    const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith({
      source: 'papierkram',
      externalRef: 'papierkram:invoice:501',
      description: 'Website relaunch',
      invoiceId: 'RE-2026-001',
      invoiceDate: '2026-11-20',
      dueDate: '2026-12-04',
      currency: 'EUR',
      accountingType: 'RECEIVABLE',
      receiverId: 'company-new-1',
      netAmount: '300.00',
      taxAmount: '45.00',
      totalAmount: '345.00',
      amountDue: '345.00',
      lineItems: [
        {
          name: 'Webdesign',
          quantity: 2,
          unitAmount: '100',
          taxPercentage: 19,
          netAmount: '200.00',
          taxAmount: '38.00',
          totalAmount: '238.00',
        },
        {
          name: 'Fachbuch',
          quantity: 1,
          unitAmount: '100',
          taxPercentage: 7,
          netAmount: '100.00',
          taxAmount: '7.00',
          totalAmount: '107.00',
        },
      ],
      taxItems: [
        { name: '19%', taxPercentage: 19, netAmount: '200.00', taxAmount: '38.00' },
        { name: '7%', taxPercentage: 7, netAmount: '100.00', taxAmount: '7.00' },
      ],
      fileName: 'RE-2026-001.pdf',
      contentType: 'application/pdf',
      contentBase64: PDF_BASE64,
    });
    // Structured import, not the OCR pipeline.
    expect(context.data.importDocument).not.toHaveBeenCalled();
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        system: 'papierkram',
        entity: 'invoice',
        externalId: '501',
        localId: 'imported-doc-1',
        metadata: expect.objectContaining({ invoiceNumber: 'RE-2026-001', paidAmount: '0.00' }),
      })
    );
    expect(context.data.patchDocumentIntegrationMeta).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: 'imported-doc-1', system: 'papierkram', externalId: '501', status: 'synced' })
    );
    expect(context.payments.create).not.toHaveBeenCalled();
  });

  it('sends the API token, Accept headers and the account base URL', async () => {
    const context = createMockContext({ subdomain: 'https://MeineFirma.papierkram.de/' });
    serve({ list: () => invoiceList([listed()]), detail: () => jsonResponse(detail()) });

    await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    const [listCall, detailCall, pdfCall] = mockFetch.mock.calls as Array<[string, { headers: Record<string, string>; responseType?: string }]>;
    expect(listCall[0]).toMatch(/^https:\/\/meinefirma\.papierkram\.de\/api\/v1\/income\/invoices\?/);
    expect(listCall[1].headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer pk-token-123' });
    expect(detailCall[0]).toBe('https://meinefirma.papierkram.de/api/v1/income/invoices/501');
    expect(pdfCall[0]).toBe('https://meinefirma.papierkram.de/api/v1/income/invoices/501/pdf');
    expect(pdfCall[1].headers).toEqual({ Accept: 'application/pdf', Authorization: 'Bearer pk-token-123' });
    expect(pdfCall[1].responseType).toBe('base64');
    expect(context.credentials.getApiKey).toHaveBeenCalledWith('papierkram');
  });

  it('lists the lookback window with the largest page size', async () => {
    const context = createMockContext({ lookbackDays: 30 });
    serve({ list: () => invoiceList([]) });

    await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    const url = new URL(fetchUrl(0));
    expect(url.searchParams.get('document_date_range_start')).toBe(isoDaysAgo(30));
    expect(url.searchParams.get('page_size')).toBe('100');
    expect(url.searchParams.get('page')).toBe('1');
  });

  it('follows pagination until has_more is false', async () => {
    const context = createMockContext();
    serve({
      list: (url) =>
        new URL(url).searchParams.get('page') === '1'
          ? invoiceList([listed({ id: 501 })], true, 1)
          : invoiceList([listed({ id: 502, invoice_no: 'RE-2026-002' })], false, 2),
      detail: (id) => jsonResponse(detail({ id, invoice_no: id === 501 ? 'RE-2026-001' : 'RE-2026-002' })),
    });

    const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    expect(calls(/\/income\/invoices$/)).toHaveLength(2);
    expect(result.processed).toBe(2);
    expect(result.imported).toBe(2);
  });

  it('skips drafts, cancelled invoices and invoices without a number without fetching their details', async () => {
    const context = createMockContext();
    serve({
      list: () =>
        invoiceList([
          listed({ id: 1, state: 'draft', invoice_no: null }),
          listed({ id: 2, state: 'canceled' }),
          listed({ id: 3, invoice_no: null }),
        ]),
    });

    const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.skipped).toBe(3);
    expect(result.imported).toBe(0);
    expect(calls(/\/income\/invoices\/\d+/)).toHaveLength(0);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
  });

  it('does not import an invoice again on the next run', async () => {
    const context = createMockContext();
    useMappingStore(context);
    serve({ list: () => invoiceList([listed()]), detail: () => jsonResponse(detail()) });

    const first = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);
    const second = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    expect(first.imported).toBe(1);
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(1);
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(1);
    expect(calls(/\/income\/invoices\/501$/)).toHaveLength(1);
    expect(calls(/\/pdf$/)).toHaveLength(1);
  });

  it('creates a company once and reuses it through the customer mapping', async () => {
    const context = createMockContext();
    useMappingStore(context);
    serve({
      list: () => invoiceList([listed({ id: 501 }), listed({ id: 502, invoice_no: 'RE-2026-002' })]),
      detail: (id) => jsonResponse(detail({ id, invoice_no: id === 501 ? 'RE-2026-001' : 'RE-2026-002' })),
    });

    await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    expect(context.data.createCompany).toHaveBeenCalledTimes(1);
    expect(context.data.createCompany).toHaveBeenCalledWith({
      name: 'Mustermann GmbH',
      email: 'buchhaltung@mustermann.test',
      vatId: 'DE123456789',
      street: 'Dotzheimer Str. 36',
      zip: '65185',
      city: 'Wiesbaden',
      country: 'Deutschland',
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'company', externalId: '3214', localId: 'company-new-1' })
    );
    const receivers = (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => (call[0] as { receiverId: string }).receiverId
    );
    expect(receivers).toEqual(['company-new-1', 'company-new-1']);
  });

  it('uses an existing InvoiceLeaf company that matches the customer email', async () => {
    const context = createMockContext();
    (context.data.listCompanies as ReturnType<typeof vi.fn>).mockResolvedValue({
      items: [{ id: 'company-9', name: 'Mustermann', email: 'BUCHHALTUNG@mustermann.test' }],
      total: 1,
      page: 1,
      limit: 10,
      hasMore: false,
    });
    serve({ list: () => invoiceList([listed()]), detail: () => jsonResponse(detail()) });

    await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    expect(context.data.createCompany).not.toHaveBeenCalled();
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(expect.objectContaining({ receiverId: 'company-9' }));
  });

  it('adds document discounts as a line and uses the invoice totals for a single VAT rate', async () => {
    const context = createMockContext();
    serve({
      list: () => invoiceList([listed()]),
      detail: () =>
        jsonResponse(
          detail({
            total_net: 270,
            total_vat: 51.3,
            total_gross: 321.3,
            outstanding_amount: '321.3',
            document_charges: [{ type_of: 'document_discount', name: 'Rabatt', discount_calculated: 30, discount_percentage: 0.1 }],
            line_items: [
              { type_of: 'position', name: 'Beratung', quantity: 3, price: 100, vat_rate: '19%', total_net: 300, total_vat: 57, total_gross: 357 },
            ],
          })
        ),
    });

    await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        netAmount: '270.00',
        taxAmount: '51.30',
        totalAmount: '321.30',
        amountDue: '321.30',
        lineItems: [
          expect.objectContaining({ name: 'Beratung', netAmount: '300.00' }),
          { name: 'Rabatt', netAmount: '-30.00' },
        ],
        taxItems: [{ name: '19%', taxPercentage: 19, netAmount: '270.00', taxAmount: '51.30' }],
      })
    );
  });

  it('leaves out the VAT breakdown when a document discount spreads across several rates', async () => {
    const context = createMockContext();
    serve({
      list: () => invoiceList([listed()]),
      detail: () =>
        jsonResponse(detail({ document_charges: [{ type_of: 'document_discount', name: 'Rabatt', discount_calculated: 30 }] })),
    });

    await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    const input = (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls[0]![0] as Record<string, unknown>;
    expect(input.taxItems).toBeUndefined();
  });

  it('does not send a net unit price for invoices with gross prices', async () => {
    const context = createMockContext();
    serve({ list: () => invoiceList([listed()]), detail: () => jsonResponse(detail({ gross: true })) });

    await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    const input = (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      lineItems: Array<{ unitAmount?: string }>;
    };
    expect(input.lineItems.map((item) => item.unitAmount)).toEqual([undefined, undefined]);
  });

  it('imports without a file when the PDF download fails', async () => {
    const context = createMockContext();
    serve({
      list: () => invoiceList([listed()]),
      detail: () => jsonResponse(detail()),
      pdf: () => jsonResponse({ type: 'error', message: 'not found' }, 404),
    });

    const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(1);
    expect(result.failed).toBe(0);
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({ contentBase64: undefined, fileName: undefined, contentType: undefined })
    );
    expect(context.logger.warn).toHaveBeenCalled();
  });

  it('does not download the PDF when attaching is disabled', async () => {
    const context = createMockContext({ attachProviderPdf: false });
    serve({ list: () => invoiceList([listed()]), detail: () => jsonResponse(detail()) });

    const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(1);
    expect(calls(/\/pdf$/)).toHaveLength(0);
  });

  it('defers new invoices beyond the per-run limit to the next run', async () => {
    const context = createMockContext({ maxInvoicesPerRun: 1 });
    useMappingStore(context);
    serve({
      list: () =>
        invoiceList([
          listed({ id: 502, invoice_no: 'RE-2026-002', document_date: '2026-11-25' }),
          listed({ id: 501, invoice_no: 'RE-2026-001', document_date: '2026-11-20' }),
        ]),
      detail: (id) => jsonResponse(detail({ id, invoice_no: id === 501 ? 'RE-2026-001' : 'RE-2026-002' })),
    });
    (context.data.createStructuredDocument as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ documentId: 'doc-501', duplicate: false })
      .mockResolvedValueOnce({ documentId: 'doc-502', duplicate: false });

    const first = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);
    const second = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

    // Oldest first.
    expect(first.imported).toBe(1);
    expect(first.deferred).toBe(1);
    expect(calls(/\/income\/invoices\/\d+$/)[0]).toMatch(/\/501$/);
    expect(second.imported).toBe(1);
    expect(second.deferred).toBe(0);
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(2);
  });

  describe('payments', () => {
    it('records the payment of an invoice that is paid in full at import', async () => {
      const context = createMockContext();
      const store = useMappingStore(context);
      const paid = { state: 'paid', outstanding_amount: '0.0', paid_at_date: '2026-11-28' };
      serve({ list: () => invoiceList([listed(paid)]), detail: () => jsonResponse(detail(paid)) });

      const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

      expect(result.paymentsRecorded).toBe(1);
      expect(context.data.createStructuredDocument).toHaveBeenCalledWith(expect.objectContaining({ amountDue: '0.00' }));
      expect(context.payments.create).toHaveBeenCalledWith({
        paymentDate: '2026-11-28',
        amount: '345.00',
        currency: 'EUR',
        direction: 'INCOMING',
        reference: 'Papierkram invoice RE-2026-001',
        externalRef: 'papierkram:payment:501:34500',
        allocations: [{ documentId: 'imported-doc-1', amount: '345.00' }],
      });
      expect(store.get('papierkram|payment|501:34500')?.localId).toBe('payment-1');
      expect(store.get('papierkram|invoice|501')?.metadata?.paidAmount).toBe('345.00');
    });

    it('records partial payments and the rest on later runs, each once', async () => {
      const context = createMockContext();
      useMappingStore(context);
      let state: Record<string, unknown> = { outstanding_amount: '145.0' };
      serve({ list: () => invoiceList([listed(state)]), detail: () => jsonResponse(detail(state)) });
      (context.payments.create as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({ paymentId: 'payment-1', duplicate: false, status: 'MATCHED' })
        .mockResolvedValueOnce({ paymentId: 'payment-2', duplicate: false, status: 'MATCHED' });

      const first = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);
      state = { state: 'paid', outstanding_amount: '0.0', paid_at_date: '2026-12-01' };
      const second = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);
      const third = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

      expect(first.paymentsRecorded).toBe(1);
      expect(second.paymentsRecorded).toBe(1);
      expect(third.paymentsRecorded).toBe(0);
      const createCalls = (context.payments.create as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0]);
      expect(createCalls).toEqual([
        expect.objectContaining({
          amount: '200.00',
          paymentDate: isoDaysAgo(0),
          externalRef: 'papierkram:payment:501:20000',
        }),
        expect.objectContaining({
          amount: '145.00',
          paymentDate: '2026-12-01',
          externalRef: 'papierkram:payment:501:34500',
          allocations: [{ documentId: 'imported-doc-1', amount: '145.00' }],
        }),
      ]);
      // Already imported invoices are not fetched again.
      expect(calls(/\/income\/invoices\/501$/)).toHaveLength(1);
    });

    it('does not record a payment twice when the payment mapping exists', async () => {
      const context = createMockContext();
      const store = useMappingStore(context);
      store.set('papierkram|invoice|501', {
        system: 'papierkram',
        entity: 'invoice',
        localId: 'doc-501',
        externalId: '501',
        metadata: { paidAmount: '0.00' },
      });
      store.set('papierkram|payment|501:34500', {
        system: 'papierkram',
        entity: 'payment',
        localId: 'payment-old',
        externalId: '501:34500',
      });
      serve({ list: () => invoiceList([listed({ outstanding_amount: '0.0', paid_at_date: '2026-11-28' })]) });

      const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

      expect(result.paymentsRecorded).toBe(0);
      expect(context.payments.create).not.toHaveBeenCalled();
      expect(store.get('papierkram|invoice|501')?.metadata?.paidAmount).toBe('345.00');
    });

    it('records nothing for invoices with deducted down payments', async () => {
      const context = createMockContext();
      const state = { down_payment_total_gross: 100, outstanding_amount: '0.0', paid_at_date: '2026-11-28' };
      serve({ list: () => invoiceList([listed(state)]), detail: () => jsonResponse(detail(state)) });

      const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

      expect(result.imported).toBe(1);
      expect(context.payments.create).not.toHaveBeenCalled();
    });

    it('records nothing for an imported invoice that was cancelled', async () => {
      const context = createMockContext();
      const store = useMappingStore(context);
      store.set('papierkram|invoice|501', {
        system: 'papierkram',
        entity: 'invoice',
        localId: 'doc-501',
        externalId: '501',
        metadata: { paidAmount: '0.00' },
      });
      serve({ list: () => invoiceList([listed({ state: 'canceled', outstanding_amount: '0.0' })]) });

      await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

      expect(context.payments.create).not.toHaveBeenCalled();
    });

    it('keeps the import when recording its payment fails', async () => {
      const context = createMockContext();
      const paid = { outstanding_amount: '0.0', paid_at_date: '2026-11-28' };
      serve({ list: () => invoiceList([listed(paid)]), detail: () => jsonResponse(detail(paid)) });
      (context.payments.create as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('payments unavailable'));

      const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

      expect(result.success).toBe(true);
      expect(result.imported).toBe(1);
      expect(result.paymentsRecorded).toBe(0);
      expect(context.logger.warn).toHaveBeenCalled();
    });
  });

  describe('errors', () => {
    it('fails the run with a clear message on 401 without retrying', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue(
        jsonResponse({ type: 'error', error_type: 'unauthorized', message: 'Invalid token' }, 401)
      );

      const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.error).toContain('status 401');
      expect(result.error).toContain('Invalid token');
      expect(result.error).toContain('Check the API token and the account subdomain');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('retries a 429 response and then succeeds', async () => {
      const context = createMockContext();
      mockFetch
        .mockResolvedValueOnce(fakeResponse('', 429, { 'Retry-After': '1' }))
        .mockResolvedValueOnce(invoiceList([]));

      const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

      expect(result.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('reports a failed invoice and continues with the next one', async () => {
      const context = createMockContext();
      serve({
        list: () => invoiceList([listed({ id: 501 }), listed({ id: 502, invoice_no: 'RE-2026-002' })]),
        detail: (id) =>
          id === 501
            ? jsonResponse({ type: 'error', message: "Couldn't find Income::Invoice" }, 404)
            : jsonResponse(detail({ id, invoice_no: 'RE-2026-002' })),
      });

      const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.failed).toBe(1);
      expect(result.imported).toBe(1);
      expect(result.failures).toEqual([{ externalId: '501', reason: expect.stringContaining('status 404') }]);
    });

    it('fails before any request when the subdomain is missing', async () => {
      const context = createMockContext({ subdomain: '  ' });

      const result = await pullInvoicesFromPapierkram(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.error).toContain('subdomain');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
