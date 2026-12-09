import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleInput } from '@invoiceleaf/integration-sdk';
import { pullInvoicesFromFastbill } from '../handlers/pullInvoicesFromFastbill.js';
import type { FastBillInvoice } from '../fastbill/client.js';
import { FASTBILL_API_URL } from '../fastbill/client.js';
import { createMockContext, fakeResponse, jsonResponse, mockFetch, PDF_BASE64, useMemoryStores } from './helpers.js';

const SCHEDULE_INPUT: ScheduleInput = { scheduledTime: '2026-12-09T12:00:00Z' };
const NOW = new Date('2026-12-09T12:00:00Z');
const DOCUMENT_URL = 'https://my.fastbill.com/download/abc123.pdf';

/** A FastBill invoice as invoice.get returns it in JSON: amounts as numbers, IDs as text. */
function invoice(overrides: Partial<FastBillInvoice> = {}): FastBillInvoice {
  return {
    INVOICE_ID: '4711',
    TYPE: 'outgoing',
    STATE: 'paid',
    IS_CANCELED: '0',
    CUSTOMER_ID: '301',
    CURRENCY_CODE: 'EUR',
    INVOICE_TITLE: 'Consulting December',
    INVOICE_NUMBER: '2026-0042',
    INVOICE_DATE: '2026-12-01',
    DUE_DATE: '2026-12-15',
    PAID_DATE: '2026-12-03 00:00:00',
    IS_GROSS: '0',
    SUB_TOTAL: 1000,
    VAT_TOTAL: 190,
    TOTAL: 1190,
    ORGANIZATION: 'Muster GmbH',
    FIRST_NAME: 'Max',
    LAST_NAME: 'Muster',
    ADDRESS: 'Hauptstr. 1',
    ADDRESS_2: '',
    ZIPCODE: '10115',
    CITY: 'Berlin',
    COUNTRY_CODE: 'de',
    VAT_ID: 'DE123456789',
    ITEMS: [
      {
        INVOICE_ITEM_ID: '2',
        DESCRIPTION: 'Travel',
        QUANTITY: 1,
        UNIT_PRICE: 200,
        VAT_PERCENT: 19,
        COMPLETE_NET: 200,
        COMPLETE_GROSS: 238,
        SORT_ORDER: 2,
      },
      {
        INVOICE_ITEM_ID: '1',
        DESCRIPTION: 'Consulting',
        QUANTITY: 8,
        UNIT_PRICE: 100,
        VAT_PERCENT: 19,
        COMPLETE_NET: 800,
        COMPLETE_GROSS: 952,
        SORT_ORDER: 1,
      },
    ],
    VAT_ITEMS: [{ VAT_PERCENT: 19, COMPLETE_NET: 1000, VAT_VALUE: 190 }],
    PAYMENTS: [
      { PAYMENT_ID: '9001', DATE: '03.12.2026', AMOUNT: 1190, CURRENCY_CODE: 'EUR', NOTE: 'Thanks', TYPE: 'Girokonto' },
    ],
    LASTUPDATE: '2026-12-03 09:15:00',
    DOCUMENT_URL,
    ...overrides,
  };
}

interface FakeAccount {
  invoices: FastBillInvoice[];
  documentStatus?: number;
  /** Status codes to answer API calls with first, in order. */
  apiFailures?: number[];
  errors?: string[];
}

interface ApiCall {
  SERVICE: string;
  FILTER: Record<string, string>;
  LIMIT: number;
  OFFSET: number;
}

function dateOf(value: unknown): string {
  const text = String(value ?? '');
  const german = text.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  return german ? `${german[3]}-${german[2]}-${german[1]}` : text.slice(0, 10);
}

/** Answer requests like a FastBill account holding the given invoices. */
function serve(account: FakeAccount): void {
  mockFetch.mockImplementation(async (url: string, init: RequestInit) => {
    if (url !== FASTBILL_API_URL) {
      return account.documentStatus ? fakeResponse('', account.documentStatus) : fakeResponse(PDF_BASE64);
    }
    const failure = account.apiFailures?.shift();
    if (failure) {
      return fakeResponse('', failure);
    }
    if (account.errors) {
      return jsonResponse({ RESPONSE: { ERRORS: account.errors } });
    }
    const call = JSON.parse(init.body as string) as ApiCall;
    const filter = call.FILTER;
    const matching = account.invoices.filter(
      (i) =>
        (!filter.TYPE || i.TYPE === filter.TYPE) &&
        (!filter.START_LASTUPDATE || dateOf(i.LASTUPDATE) >= filter.START_LASTUPDATE) &&
        (!filter.START_DATE || dateOf(i.INVOICE_DATE) >= filter.START_DATE) &&
        (!filter.START_PAID_DATE || dateOf(i.PAID_DATE) >= filter.START_PAID_DATE)
    );
    return jsonResponse({
      REQUEST: call,
      RESPONSE: { INVOICES: matching.slice(call.OFFSET, call.OFFSET + call.LIMIT) },
    });
  });
}

function apiFilters(): Array<Record<string, string>> {
  return mockFetch.mock.calls
    .filter(([url]) => url === FASTBILL_API_URL)
    .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as ApiCall).FILTER);
}

function documentInput(context: ReturnType<typeof createMockContext>, call = 0): Record<string, unknown> {
  return (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls[call]![0];
}

describe('pullInvoicesFromFastbill', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('imports a paid invoice with its items, taxes, customer, PDF and payment', async () => {
    serve({ invoices: [invoice()] });
    const context = createMockContext();
    const stores = useMemoryStores(context);

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({
      success: true,
      processed: 1,
      imported: 1,
      skipped: 0,
      failed: 0,
      paymentsRecorded: 1,
      checkpointUpdated: true,
      message: 'Imported 1 FastBill invoice(s) and recorded 1 payment(s).',
    });

    expect(context.data.createCompany).toHaveBeenCalledWith({
      name: 'Muster GmbH',
      street: 'Hauptstr. 1',
      addressLine2: undefined,
      zip: '10115',
      city: 'Berlin',
      countryIso: 'DE',
      vatId: 'DE123456789',
    });

    expect(context.data.createStructuredDocument).toHaveBeenCalledWith({
      source: 'fastbill',
      externalRef: 'fastbill:invoice:4711',
      description: 'Consulting December',
      invoiceId: '2026-0042',
      invoiceDate: '2026-12-01',
      dueDate: '2026-12-15',
      currency: 'EUR',
      accountingType: 'RECEIVABLE',
      receiverId: 'company-new-1',
      netAmount: '1000',
      taxAmount: '190',
      totalAmount: '1190',
      amountDue: '0',
      lineItems: [
        {
          name: 'Consulting',
          quantity: '8',
          unitAmount: '100',
          taxPercentage: '19',
          netAmount: '800',
          taxAmount: '152.00',
          totalAmount: '952',
        },
        {
          name: 'Travel',
          quantity: '1',
          unitAmount: '200',
          taxPercentage: '19',
          netAmount: '200',
          taxAmount: '38.00',
          totalAmount: '238',
        },
      ],
      taxItems: [{ taxPercentage: '19', netAmount: '1000', taxAmount: '190' }],
      fileName: '2026-0042.pdf',
      contentType: 'application/pdf',
      contentBase64: PDF_BASE64,
    });

    expect(context.payments.create).toHaveBeenCalledWith({
      paymentDate: '2026-12-03',
      amount: '1190',
      currency: 'EUR',
      direction: 'INCOMING',
      reference: 'FastBill payment 9001',
      notes: 'Thanks',
      externalRef: 'fastbill:payment:9001',
      allocations: [{ documentId: 'imported-doc-1', amount: '1190' }],
    });

    expect(stores.mappings.get('invoice:4711')).toMatchObject({ system: 'fastbill', localId: 'imported-doc-1' });
    expect(stores.mappings.get('company:301')).toMatchObject({ localId: 'company-new-1' });
    expect(stores.mappings.get('payment:9001')).toMatchObject({
      localId: 'payment-1',
      metadata: expect.objectContaining({ type: 'Girokonto' }),
    });
    expect(context.data.patchDocumentIntegrationMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: 'imported-doc-1',
        system: 'fastbill',
        externalId: '4711',
        status: 'synced',
      })
    );
    expect(stores.state.get('fastbill:invoiceSync')).toEqual({ lastCompleteRunAt: NOW.toISOString() });

    // The PDF is fetched from DOCUMENT_URL without the API credentials.
    const documentCall = mockFetch.mock.calls.find(([url]) => url === DOCUMENT_URL)!;
    expect((documentCall[1] as RequestInit).headers).toBeUndefined();
  });

  it('reads changed, recently dated and recently paid outgoing invoices', async () => {
    serve({ invoices: [] });
    const context = createMockContext({ initialSyncLookbackDays: 30 });
    const stores = useMemoryStores(context);

    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);
    expect(apiFilters()).toEqual([
      { TYPE: 'outgoing', START_LASTUPDATE: '2026-11-09' },
      { TYPE: 'outgoing', START_DATE: '2026-11-09' },
      { TYPE: 'outgoing', START_PAID_DATE: '2026-11-09' },
    ]);

    mockFetch.mockClear();
    stores.state.set('fastbill:invoiceSync', { lastCompleteRunAt: '2026-12-09T11:00:00.000Z' });
    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);
    expect(apiFilters()).toEqual([
      { TYPE: 'outgoing', START_LASTUPDATE: '2026-12-08' },
      { TYPE: 'outgoing', START_DATE: '2026-12-02' },
      { TYPE: 'outgoing', START_PAID_DATE: '2026-12-02' },
    ]);
  });

  it('uses a 90 day lookback by default', async () => {
    serve({ invoices: [] });
    const context = createMockContext();
    useMemoryStores(context);

    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(apiFilters()[0]).toEqual({ TYPE: 'outgoing', START_LASTUPDATE: '2026-09-10' });
  });

  it('processes an invoice found by several filters once', async () => {
    serve({ invoices: [invoice()] });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(apiFilters()).toHaveLength(3);
    expect(result.processed).toBe(1);
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(1);
  });

  it('skips drafts, cancellation invoices and canceled invoices', async () => {
    // Answered regardless of the TYPE filter, to check the plugin skips them itself.
    const invoices = [
      invoice({ INVOICE_ID: '1', STATE: 'draft' }),
      invoice({ INVOICE_ID: '2', STATE: 'canceled', IS_CANCELED: '1' }),
      invoice({ INVOICE_ID: '3', STATE: 'paid', IS_CANCELED: 1 }),
      invoice({ INVOICE_ID: '4', TYPE: 'credit', STATE: 'issued' }),
    ];
    mockFetch.mockImplementation(async () => jsonResponse({ RESPONSE: { INVOICES: invoices } }));
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: true, processed: 4, skipped: 4, imported: 0 });
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(context.payments.create).not.toHaveBeenCalled();
  });

  it('imports a partly paid invoice with the open amount and records the payment', async () => {
    serve({
      invoices: [
        invoice({
          STATE: 'unpaid',
          PAID_DATE: '0000-00-00 00:00:00',
          PAYMENTS: [{ PAYMENT_ID: '9002', DATE: '05.12.2026', AMOUNT: 500.5, NOTE: '' }],
        }),
      ],
    });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result.paymentsRecorded).toBe(1);
    expect(documentInput(context).amountDue).toBe('689.50');
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentDate: '2026-12-05',
        amount: '500.5',
        currency: 'EUR',
        notes: undefined,
        externalRef: 'fastbill:payment:9002',
      })
    );
  });

  it('imports an open invoice with the full amount due and no payment', async () => {
    serve({ invoices: [invoice({ STATE: 'overdue', PAID_DATE: '0000-00-00 00:00:00', PAYMENTS: null })] });
    const context = createMockContext();
    useMemoryStores(context);

    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(documentInput(context).amountDue).toBe('1190.00');
    expect(context.payments.create).not.toHaveBeenCalled();
  });

  it('records the total as paid on PAID_DATE when a paid invoice lists no payments', async () => {
    serve({ invoices: [invoice({ PAYMENTS: [] })] });
    const context = createMockContext();
    const stores = useMemoryStores(context);

    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);
    stores.state.clear();
    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(context.payments.create).toHaveBeenCalledTimes(1);
    expect(context.payments.create).toHaveBeenCalledWith({
      paymentDate: '2026-12-03',
      amount: '1190',
      currency: 'EUR',
      direction: 'INCOMING',
      reference: 'FastBill invoice 2026-0042 marked as paid',
      notes: undefined,
      externalRef: 'fastbill:payment:invoice-4711-paid',
      allocations: [{ documentId: 'imported-doc-1', amount: '1190' }],
    });
  });

  it('derives a stable key for payments without PAYMENT_ID', async () => {
    const payments = [
      { DATE: '04.12.2026', AMOUNT: 595 },
      { DATE: '04.12.2026', AMOUNT: '595.00' },
    ];
    serve({ invoices: [invoice({ PAYMENTS: payments })] });
    const context = createMockContext();
    const stores = useMemoryStores(context);

    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);
    stores.state.clear();
    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    const refs = (context.payments.create as ReturnType<typeof vi.fn>).mock.calls.map(([input]) => input.externalRef);
    expect(refs).toEqual(['fastbill:payment:4711-2026-12-04-595.00-1', 'fastbill:payment:4711-2026-12-04-595.00-2']);
  });

  it('records a payment added later to an invoice imported earlier, once', async () => {
    const account = { invoices: [invoice({ STATE: 'unpaid', PAID_DATE: '', PAYMENTS: [] })] };
    serve(account);
    const context = createMockContext();
    const stores = useMemoryStores(context);
    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);
    expect(context.payments.create).not.toHaveBeenCalled();

    account.invoices = [invoice({ LASTUPDATE: '2026-12-09 12:30:00' })];
    const second = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);
    const third = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(second).toMatchObject({ success: true, imported: 0, skipped: 1, paymentsRecorded: 1 });
    expect(third).toMatchObject({ success: true, imported: 0, paymentsRecorded: 0 });
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(1);
    expect(context.payments.create).toHaveBeenCalledTimes(1);
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        externalRef: 'fastbill:payment:9001',
        allocations: [{ documentId: 'imported-doc-1', amount: '1190' }],
      })
    );
    expect(stores.mappings.get('payment:9001')).toBeDefined();
  });

  it('reads amounts sent as text', async () => {
    serve({
      invoices: [
        invoice({
          SUB_TOTAL: '100.00',
          VAT_TOTAL: '19.00',
          TOTAL: '119.00',
          ITEMS: [
            {
              DESCRIPTION: 'Item',
              QUANTITY: '1',
              UNIT_PRICE: '100.00',
              VAT_PERCENT: '19',
              COMPLETE_NET: '100.00',
              COMPLETE_GROSS: '119.00',
            },
          ],
          VAT_ITEMS: { VAT_PERCENT: '19.00', COMPLETE_NET: '100.00', VAT_VALUE: '19.00' },
          PAYMENTS: [{ PAYMENT_ID: '1', DATE: '2026-12-03', AMOUNT: '119.00' }],
        }),
      ],
    });
    const context = createMockContext();
    useMemoryStores(context);

    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(documentInput(context)).toMatchObject({
      netAmount: '100.00',
      taxAmount: '19.00',
      totalAmount: '119.00',
      lineItems: [
        {
          name: 'Item',
          quantity: '1',
          unitAmount: '100.00',
          netAmount: '100.00',
          taxAmount: '19.00',
          totalAmount: '119.00',
          taxPercentage: '19',
        },
      ],
      taxItems: [{ taxPercentage: '19.00', netAmount: '100.00', taxAmount: '19.00' }],
    });
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ paymentDate: '2026-12-03', amount: '119.00' })
    );
  });

  it('leaves out unit prices on invoices with gross prices', async () => {
    serve({ invoices: [invoice({ IS_GROSS: 1 })] });
    const context = createMockContext();
    useMemoryStores(context);

    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    const lineItems = documentInput(context).lineItems as Array<Record<string, unknown>>;
    expect(lineItems.map((item) => item.unitAmount)).toEqual([undefined, undefined]);
    expect(lineItems[0]).toMatchObject({ netAmount: '800', totalAmount: '952' });
  });

  it('creates a customer company once and reuses its mapping', async () => {
    serve({ invoices: [invoice({ INVOICE_ID: '1' }), invoice({ INVOICE_ID: '2', INVOICE_NUMBER: '2026-0043' })] });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(2);
    expect(context.data.createCompany).toHaveBeenCalledTimes(1);
    expect([documentInput(context, 0).receiverId, documentInput(context, 1).receiverId]).toEqual([
      'company-new-1',
      'company-new-1',
    ]);
  });

  it('matches an existing InvoiceLeaf company by name', async () => {
    serve({ invoices: [invoice()] });
    const context = createMockContext();
    useMemoryStores(context);
    (context.data.listCompanies as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      items: [{ id: 'company-existing', name: 'Muster GmbH', lastUpdate: 0, created: 0 }],
      total: 1,
      page: 1,
      limit: 10,
      hasMore: false,
    });

    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(context.data.listCompanies).toHaveBeenCalledWith({ query: 'Muster GmbH', limit: 10 });
    expect(context.data.createCompany).not.toHaveBeenCalled();
    expect(documentInput(context).receiverId).toBe('company-existing');
  });

  it('names a private customer by first and last name', async () => {
    serve({ invoices: [invoice({ ORGANIZATION: '' })] });
    const context = createMockContext();
    useMemoryStores(context);

    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(context.data.createCompany).toHaveBeenCalledWith(expect.objectContaining({ name: 'Max Muster' }));
  });

  it('imports the invoice without a file when the PDF download fails', async () => {
    serve({ invoices: [invoice()], documentStatus: 404 });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: true, imported: 1, checkpointUpdated: true });
    expect(documentInput(context)).toMatchObject({
      contentBase64: undefined,
      fileName: undefined,
      contentType: undefined,
    });
    expect(context.logger.warn).toHaveBeenCalledWith(
      'FastBill invoice PDF download failed; importing without the file.',
      expect.objectContaining({ invoiceId: '4711' })
    );
  });

  it('does not follow a document URL outside fastbill.com', async () => {
    serve({ invoices: [invoice({ DOCUMENT_URL: 'https://files.example.com/invoice.pdf' })] });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(1);
    expect(documentInput(context).contentBase64).toBeUndefined();
    expect(mockFetch.mock.calls.every(([url]) => url === FASTBILL_API_URL)).toBe(true);
  });

  it('does not import an invoice twice', async () => {
    serve({ invoices: [invoice()] });
    const context = createMockContext();
    const stores = useMemoryStores(context);
    await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);
    stores.state.clear();

    const second = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(second).toMatchObject({ success: true, processed: 1, imported: 0, skipped: 1, paymentsRecorded: 0 });
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(1);
    expect(context.payments.create).toHaveBeenCalledTimes(1);
  });

  it('keeps the checkpoint and retries an invoice whose import failed', async () => {
    serve({ invoices: [invoice()] });
    const context = createMockContext();
    const stores = useMemoryStores(context);
    (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Storage unavailable')
    );

    const first = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);
    const second = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(first).toMatchObject({
      success: false,
      failed: 1,
      checkpointUpdated: false,
      failures: [{ externalId: '4711', reason: 'Storage unavailable' }],
    });
    expect(first.message).toContain('with 1 failure(s)');
    expect(second).toMatchObject({ success: true, imported: 1, checkpointUpdated: true });
    expect(stores.mappings.get('invoice:4711')).toMatchObject({ localId: 'imported-doc-1' });
  });

  it('does not store the invoice mapping when recording its payments fails', async () => {
    serve({ invoices: [invoice()] });
    const context = createMockContext();
    const stores = useMemoryStores(context);
    (context.payments.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('Payments down'));

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: false, failed: 1, imported: 0, checkpointUpdated: false });
    expect(stores.mappings.has('invoice:4711')).toBe(false);
  });

  it('imports at most 25 invoices per run and still records payments of imported ones', async () => {
    const invoices = Array.from({ length: 30 }, (_, i) =>
      invoice({ INVOICE_ID: String(100 + i), INVOICE_NUMBER: `N-${i}`, PAYMENTS: [] })
    );
    const imported = invoice({
      INVOICE_ID: '999',
      PAYMENTS: [{ PAYMENT_ID: 'p-999', DATE: '04.12.2026', AMOUNT: 1190 }],
    });
    serve({ invoices: [...invoices, imported] });
    const context = createMockContext();
    const stores = useMemoryStores(context);
    stores.mappings.set('invoice:999', {
      system: 'fastbill',
      entity: 'invoice',
      localId: 'doc-999',
      externalId: '999',
    });

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: true, imported: 25, checkpointUpdated: false });
    expect(result.message).toContain('5 more invoice(s) follow in the next run.');
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        externalRef: 'fastbill:payment:p-999',
        allocations: [{ documentId: 'doc-999', amount: '1190' }],
      })
    );
    expect(stores.state.has('fastbill:invoiceSync')).toBe(false);
  });

  it('retries a rate-limited call and continues', async () => {
    serve({ invoices: [invoice()], apiFailures: [429] });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: true, imported: 1 });
    expect(apiFilters()).toHaveLength(4);
  });

  it('fails the run with a clear error when FastBill rejects the credentials', async () => {
    serve({ invoices: [invoice()], apiFailures: [401] });
    const context = createMockContext();
    const stores = useMemoryStores(context);

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({
      success: false,
      checkpointUpdated: false,
      error: 'FastBill rejected the login email or API key (HTTP 401).',
    });
    expect(stores.state.size).toBe(0);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
  });

  it('fails the run when FastBill reports errors in the response', async () => {
    serve({ invoices: [], errors: ['Too many requests'] });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({
      success: false,
      error: 'FastBill reported an error for invoice.get: Too many requests',
    });
  });

  it('fails the run when the login email is not configured', async () => {
    const context = createMockContext({ loginEmail: undefined });
    useMemoryStores(context);

    const result = await pullInvoicesFromFastbill(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: false, error: 'The FastBill login email is not configured.' });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
