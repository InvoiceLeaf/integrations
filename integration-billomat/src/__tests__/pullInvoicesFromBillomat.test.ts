import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleInput } from '@invoiceleaf/integration-sdk';
import { pullInvoicesFromBillomat } from '../handlers/pullInvoicesFromBillomat.js';
import type {
  BillomatClientRecord,
  BillomatInvoice,
  BillomatInvoiceItem,
  BillomatPayment,
} from '../billomat/client.js';
import { billomatList, createMockContext, fakeResponse, mockFetch, PDF_BASE64, useMemoryStores } from './helpers.js';

const SCHEDULE_INPUT: ScheduleInput = { scheduledTime: '2026-12-09T12:00:00Z' };
const NOW = new Date('2026-12-09T12:00:00Z');

function invoice(overrides: Partial<BillomatInvoice> = {}): BillomatInvoice {
  return {
    id: '101',
    client_id: '501',
    created: '2026-12-01T10:00:00+01:00',
    updated: '2026-12-01T10:05:00+01:00',
    invoice_number: 'RE-2026-101',
    status: 'PAID',
    date: '2026-12-01',
    due_date: '2026-12-15',
    title: '',
    label: 'Web design December',
    total_net: '1000',
    total_gross: '1190',
    net_gross: 'NET',
    paid_amount: '1190',
    open_amount: '0',
    currency_code: 'EUR',
    invoice_id: '',
    taxes: {
      tax: {
        name: 'MwSt',
        rate: '19',
        amount: '190',
        amount_rounded: '190',
        amount_net: '1000',
        amount_net_rounded: '1000',
      },
    },
    ...overrides,
  };
}

const ITEMS: BillomatInvoiceItem[] = [
  {
    id: '9002',
    position: '2',
    unit: '',
    quantity: '1',
    unit_price: '200',
    tax_name: 'MwSt',
    tax_rate: '19',
    title: '',
    description: 'Hosting',
    total_net: '200',
    total_gross: '238',
  },
  {
    id: '9001',
    position: '1',
    unit: 'Stunde',
    quantity: '8',
    unit_price: '100',
    tax_name: 'MwSt',
    tax_rate: '19',
    title: 'Design',
    description: 'Layout and assets',
    total_net: '800',
    total_gross: '952',
  },
];

const CLIENT: BillomatClientRecord = {
  id: '501',
  name: 'Acme GmbH',
  first_name: '',
  last_name: '',
  email: 'billing@acme.example',
  street: 'Hauptstr. 1',
  zip: '10115',
  city: 'Berlin',
  state: '',
  country_code: 'DE',
  vat_number: 'DE123456789',
  tax_number: '',
  phone: '',
  www: '',
};

function payment(overrides: Partial<BillomatPayment> = {}): BillomatPayment {
  return {
    id: '7001',
    created: '2026-12-02T09:00:00+01:00',
    invoice_id: '101',
    date: '2026-12-02',
    amount: '1190',
    comment: 'Bank transfer',
    type: 'BANK_TRANSFER',
    ...overrides,
  };
}

interface FakeAccount {
  invoices: BillomatInvoice[];
  items?: Record<string, BillomatInvoiceItem[]>;
  clients?: Record<string, BillomatClientRecord>;
  payments?: BillomatPayment[];
  pdfStatus?: number;
  /** Status codes to answer instead, per path, in order. */
  failures?: Record<string, number[]>;
  rateLimitRemaining?: number;
}

/** Answer requests like a Billomat account holding the given records. */
function serve(account: FakeAccount): void {
  mockFetch.mockImplementation(async (url: string) => {
    const [path = '', query = ''] = url.replace('https://mycompany.billomat.net/api', '').split('?');
    const params = new URLSearchParams(query);
    const failure = account.failures?.[path]?.shift();
    if (failure) {
      return fakeResponse('{"errors":{"error":"failure"}}', failure);
    }
    const page = Number(params.get('page') ?? '1');
    const perPage = Number(params.get('per_page') ?? '100');
    const pageOf = <T>(items: T[]): T[] => items.slice((page - 1) * perPage, page * perPage);
    const headers: Record<string, string> =
      account.rateLimitRemaining === undefined ? {} : { 'X-Rate-Limit-Remaining': String(account.rateLimitRemaining) };
    const list = (listKey: string, itemKey: string, items: unknown[]): object => {
      const response = billomatList(listKey, itemKey, pageOf(items), items.length) as { headers: Headers };
      for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
      return response;
    };

    if (path === '/invoices') {
      return list('invoices', 'invoice', account.invoices);
    }
    const pdf = path.match(/^\/invoices\/(\d+)\/pdf$/);
    if (pdf) {
      return account.pdfStatus ? fakeResponse('', account.pdfStatus) : fakeResponse(PDF_BASE64, 200, headers);
    }
    if (path === '/invoice-items') {
      return list('invoice-items', 'invoice-item', account.items?.[params.get('invoice_id') ?? ''] ?? []);
    }
    const client = path.match(/^\/clients\/(\d+)$/);
    if (client) {
      const record = account.clients?.[client[1]!];
      return record ? fakeResponse(JSON.stringify({ client: record }), 200, headers) : fakeResponse('', 404);
    }
    if (path === '/invoice-payments') {
      const invoiceId = params.get('invoice_id');
      const from = params.get('from');
      const payments = (account.payments ?? []).filter(
        (p) => (!invoiceId || p.invoice_id === invoiceId) && (!from || (p.date ?? '') >= from)
      );
      return list('invoice-payments', 'invoice-payment', payments);
    }
    throw new Error(`Unexpected request: ${url}`);
  });
}

function requestedPaths(): string[] {
  return mockFetch.mock.calls.map(([url]) => String(url).replace('https://mycompany.billomat.net/api', ''));
}

describe('pullInvoicesFromBillomat', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('imports a paid invoice with its items, taxes, client, PDF and payment', async () => {
    serve({ invoices: [invoice()], items: { '101': ITEMS }, clients: { '501': CLIENT }, payments: [payment()] });
    const context = createMockContext();
    const stores = useMemoryStores(context);

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({
      success: true,
      processed: 1,
      imported: 1,
      skipped: 0,
      failed: 0,
      paymentsRecorded: 1,
      checkpointUpdated: true,
      message: 'Imported 1 Billomat invoice(s) and recorded 1 payment(s).',
    });

    expect(context.data.createCompany).toHaveBeenCalledWith({
      name: 'Acme GmbH',
      email: 'billing@acme.example',
      phone: undefined,
      url: undefined,
      street: 'Hauptstr. 1',
      zip: '10115',
      city: 'Berlin',
      state: undefined,
      countryIso: 'DE',
      vatId: 'DE123456789',
      taxNumber: undefined,
    });

    expect(context.data.createStructuredDocument).toHaveBeenCalledWith({
      source: 'billomat',
      externalRef: 'billomat:invoice:101',
      description: 'Web design December',
      invoiceId: 'RE-2026-101',
      invoiceDate: '2026-12-01',
      dueDate: '2026-12-15',
      currency: 'EUR',
      accountingType: 'RECEIVABLE',
      receiverId: 'company-new-1',
      netAmount: '1000',
      taxAmount: '190.00',
      totalAmount: '1190',
      amountDue: '0',
      lineItems: [
        {
          name: 'Design',
          quantity: '8',
          unitAmount: '100',
          taxPercentage: '19',
          netAmount: '800',
          taxAmount: '152.00',
          totalAmount: '952',
        },
        {
          name: 'Hosting',
          quantity: '1',
          unitAmount: '200',
          taxPercentage: '19',
          netAmount: '200',
          taxAmount: '38.00',
          totalAmount: '238',
        },
      ],
      taxItems: [{ name: 'MwSt', taxPercentage: '19', netAmount: '1000', taxAmount: '190' }],
      fileName: 'RE-2026-101.pdf',
      contentType: 'application/pdf',
      contentBase64: PDF_BASE64,
    });

    expect(context.payments.create).toHaveBeenCalledWith({
      paymentDate: '2026-12-02',
      amount: '1190',
      currency: 'EUR',
      direction: 'INCOMING',
      reference: 'Billomat payment 7001',
      notes: 'Bank transfer',
      externalRef: 'billomat:payment:7001',
      allocations: [{ documentId: 'imported-doc-1', amount: '1190' }],
    });

    expect(stores.mappings.get('invoice:101')).toMatchObject({ system: 'billomat', localId: 'imported-doc-1' });
    expect(stores.mappings.get('company:501')).toMatchObject({ localId: 'company-new-1' });
    expect(stores.mappings.get('payment:7001')).toMatchObject({ localId: 'payment-1' });
    expect(context.data.patchDocumentIntegrationMeta).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: 'imported-doc-1', system: 'billomat', externalId: '101', status: 'synced' })
    );
    expect(stores.state.get('billomat:invoiceSync')).toEqual({ lastCompleteRunAt: NOW.toISOString() });
  });

  it('asks Billomat only for finalized invoices in the lookback window', async () => {
    serve({ invoices: [] });
    const context = createMockContext({ initialSyncLookbackDays: 30 });
    useMemoryStores(context);

    await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    const [listUrl] = mockFetch.mock.calls[0] as [string];
    expect(listUrl).toContain('/api/invoices?status=OPEN%2COVERDUE%2CPAID&from=2026-11-09');
  });

  it('uses a 90 day lookback by default', async () => {
    serve({ invoices: [] });
    const context = createMockContext();
    useMemoryStores(context);

    await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(String(mockFetch.mock.calls[0]![0])).toContain('from=2026-09-10');
  });

  it('skips drafts, canceled invoices and correction invoices', async () => {
    serve({
      invoices: [
        invoice({ id: '1', status: 'DRAFT', invoice_number: '' }),
        invoice({ id: '2', status: 'CANCELED' }),
        invoice({ id: '3', status: 'PAID', invoice_id: '101', total_net: '-1000', total_gross: '-1190' }),
      ],
    });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: true, processed: 3, skipped: 3, imported: 0 });
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(
      requestedPaths().filter((path) => !path.startsWith('/invoices?') && !path.startsWith('/invoice-payments?from'))
    ).toEqual([]);
  });

  it('imports an open invoice with its amount due and no payment lookup', async () => {
    serve({
      invoices: [invoice({ status: 'OPEN', paid_amount: '0', open_amount: '1190' })],
      items: { '101': ITEMS },
      clients: { '501': CLIENT },
    });
    const context = createMockContext();
    useMemoryStores(context);

    await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({ amountDue: '1190', totalAmount: '1190' })
    );
    expect(requestedPaths().some((path) => path.startsWith('/invoice-payments?invoice_id'))).toBe(false);
    expect(context.payments.create).not.toHaveBeenCalled();
  });

  it('leaves out unit prices on invoices with gross prices', async () => {
    serve({ invoices: [invoice({ net_gross: 'GROSS' })], items: { '101': ITEMS }, clients: { '501': CLIENT } });
    const context = createMockContext();
    useMemoryStores(context);

    await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    const input = (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(input.lineItems.map((item: { unitAmount?: string }) => item.unitAmount)).toEqual([undefined, undefined]);
    expect(input.lineItems[0]).toMatchObject({ netAmount: '800', totalAmount: '952', taxAmount: '152.00' });
  });

  it('reads several tax rates and falls back to unrounded tax amounts', async () => {
    serve({
      invoices: [
        invoice({
          total_net: '300',
          total_gross: '345.00',
          taxes: {
            tax: [
              { name: 'MwSt 19%', rate: '19', amount: '38', amount_net: '200' },
              { name: 'MwSt 7%', rate: '7', amount: '7', amount_net: '100' },
            ],
          },
        }),
      ],
      clients: { '501': CLIENT },
    });
    const context = createMockContext();
    useMemoryStores(context);

    await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        taxAmount: '45.00',
        lineItems: undefined,
        taxItems: [
          { name: 'MwSt 19%', taxPercentage: '19', netAmount: '200', taxAmount: '38' },
          { name: 'MwSt 7%', taxPercentage: '7', netAmount: '100', taxAmount: '7' },
        ],
      })
    );
  });

  it('creates a client company once and reuses its mapping', async () => {
    serve({
      invoices: [invoice({ id: '101' }), invoice({ id: '102', invoice_number: 'RE-2026-102', paid_amount: '0' })],
      items: { '101': ITEMS, '102': ITEMS },
      clients: { '501': CLIENT },
      payments: [payment()],
    });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(2);
    expect(context.data.createCompany).toHaveBeenCalledTimes(1);
    expect(requestedPaths().filter((path) => path.startsWith('/clients/'))).toEqual(['/clients/501']);
    const calls = (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.map(([input]) => input.receiverId)).toEqual(['company-new-1', 'company-new-1']);
  });

  it('matches an existing InvoiceLeaf company by email', async () => {
    serve({ invoices: [invoice({ paid_amount: '0' })], items: { '101': ITEMS }, clients: { '501': CLIENT } });
    const context = createMockContext();
    useMemoryStores(context);
    (context.data.listCompanies as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      items: [{ id: 'company-existing', name: 'ACME', email: 'Billing@Acme.example', lastUpdate: 0, created: 0 }],
      total: 1,
      page: 1,
      limit: 10,
      hasMore: false,
    });

    await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(context.data.listCompanies).toHaveBeenCalledWith({ query: 'billing@acme.example', limit: 10 });
    expect(context.data.createCompany).not.toHaveBeenCalled();
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({ receiverId: 'company-existing' })
    );
  });

  it('names a person client by first and last name', async () => {
    serve({
      invoices: [invoice({ paid_amount: '0' })],
      clients: { '501': { ...CLIENT, name: '', first_name: 'Erika', last_name: 'Muster', email: '' } },
    });
    const context = createMockContext();
    useMemoryStores(context);

    await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(context.data.createCompany).toHaveBeenCalledWith(expect.objectContaining({ name: 'Erika Muster' }));
  });

  it('imports the invoice without a file when the PDF download fails', async () => {
    serve({
      invoices: [invoice({ paid_amount: '0' })],
      items: { '101': ITEMS },
      clients: { '501': CLIENT },
      pdfStatus: 404,
    });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: true, imported: 1, checkpointUpdated: true });
    const input = (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(input.contentBase64).toBeUndefined();
    expect(input.fileName).toBeUndefined();
    expect(input.contentType).toBeUndefined();
    expect(context.logger.warn).toHaveBeenCalledWith(
      'Billomat invoice PDF download failed; importing without the file.',
      expect.objectContaining({ invoiceId: '101' })
    );
  });

  it('does not import an invoice twice', async () => {
    serve({ invoices: [invoice()], items: { '101': ITEMS }, clients: { '501': CLIENT }, payments: [payment()] });
    const context = createMockContext();
    const stores = useMemoryStores(context);
    await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);
    // Same records, but a run without a checkpoint has to look at all of them again.
    stores.state.clear();

    const second = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(second).toMatchObject({ success: true, processed: 1, imported: 0, skipped: 1, paymentsRecorded: 0 });
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(1);
    expect(context.payments.create).toHaveBeenCalledTimes(1);
  });

  it('pages through the invoice list', async () => {
    const imported = Array.from({ length: 100 }, (_, i) => invoice({ id: String(1000 + i), paid_amount: '0' }));
    serve({
      invoices: [...imported, invoice({ id: '2000', paid_amount: '0' })],
      clients: { '501': CLIENT },
    });
    const context = createMockContext();
    const stores = useMemoryStores(context);
    for (const record of imported) {
      stores.mappings.set(`invoice:${record.id}`, {
        system: 'billomat',
        entity: 'invoice',
        localId: `doc-${record.id}`,
        externalId: record.id,
      });
    }

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ processed: 101, skipped: 100, imported: 1 });
    expect(
      requestedPaths()
        .filter((path) => path.startsWith('/invoices?'))
        .map((path) => path.split('&').pop())
    ).toEqual(['page=1', 'page=2']);
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({ externalRef: 'billomat:invoice:2000' })
    );
  });

  it('reads from the last complete run and skips records that have not changed since', async () => {
    serve({
      invoices: [
        invoice({ id: '101', updated: '2026-12-08T09:00:00+01:00' }),
        invoice({ id: '102', updated: '2026-12-09T13:30:00+01:00', paid_amount: '0' }),
      ],
      items: { '102': ITEMS },
      clients: { '501': CLIENT },
      payments: [payment({ invoice_id: '101', created: '2026-12-08T09:00:00+01:00' })],
    });
    const context = createMockContext();
    const stores = useMemoryStores(context);
    stores.state.set('billomat:invoiceSync', { lastCompleteRunAt: '2026-12-09T11:00:00.000Z' });

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(String(mockFetch.mock.calls[0]![0])).toContain('from=2026-11-09');
    expect(result).toMatchObject({ processed: 1, imported: 1, paymentsRecorded: 0 });
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({ externalRef: 'billomat:invoice:102' })
    );
    expect(context.mappings.findByExternal).not.toHaveBeenCalledWith(expect.objectContaining({ externalId: '101' }));
    expect(stores.state.get('billomat:invoiceSync')).toEqual({ lastCompleteRunAt: NOW.toISOString() });
  });

  it('records payments entered later for invoices imported earlier, once', async () => {
    serve({
      invoices: [],
      payments: [
        payment({ id: '7001', invoice_id: '101', amount: '500.5', date: '2026-12-05', comment: '' }),
        payment({ id: '7002', invoice_id: '101', amount: '689.5', type: 'INVOICE_CORRECTION' }),
        payment({ id: '7003', invoice_id: '999', amount: '10' }),
        payment({ id: '7004', invoice_id: '101', amount: '0' }),
      ],
    });
    const context = createMockContext();
    const stores = useMemoryStores(context);
    stores.mappings.set('invoice:101', {
      system: 'billomat',
      entity: 'invoice',
      localId: 'doc-101',
      externalId: '101',
      metadata: { currency: 'CHF' },
    });

    const first = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);
    stores.state.clear();
    const second = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(first).toMatchObject({ success: true, paymentsRecorded: 1 });
    expect(second).toMatchObject({ success: true, paymentsRecorded: 0 });
    expect(context.payments.create).toHaveBeenCalledTimes(1);
    expect(context.payments.create).toHaveBeenCalledWith({
      paymentDate: '2026-12-05',
      amount: '500.5',
      currency: 'CHF',
      direction: 'INCOMING',
      reference: 'Billomat payment 7001',
      notes: undefined,
      externalRef: 'billomat:payment:7001',
      allocations: [{ documentId: 'doc-101', amount: '500.5' }],
    });
    expect(stores.mappings.get('payment:7001')).toMatchObject({ localId: 'payment-1' });
  });

  it('does not count a payment InvoiceLeaf already had as new', async () => {
    serve({ invoices: [], payments: [payment()] });
    const context = createMockContext();
    const stores = useMemoryStores(context);
    stores.mappings.set('invoice:101', {
      system: 'billomat',
      entity: 'invoice',
      localId: 'doc-101',
      externalId: '101',
    });
    (context.payments.create as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      paymentId: 'payment-old',
      duplicate: true,
    });

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result.paymentsRecorded).toBe(0);
    expect(stores.mappings.get('payment:7001')).toMatchObject({ localId: 'payment-old' });
  });

  it('keeps the checkpoint and retries an invoice whose import failed', async () => {
    serve({ invoices: [invoice({ paid_amount: '0' })], items: { '101': ITEMS }, clients: { '501': CLIENT } });
    const context = createMockContext();
    const stores = useMemoryStores(context);
    (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Storage unavailable')
    );

    const first = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);
    const second = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(first).toMatchObject({
      success: false,
      failed: 1,
      checkpointUpdated: false,
      failures: [{ externalId: '101', reason: 'Storage unavailable' }],
    });
    expect(first.message).toContain('with 1 failure(s)');
    expect(second).toMatchObject({ success: true, imported: 1, checkpointUpdated: true });
    expect(stores.mappings.get('invoice:101')).toBeDefined();
  });

  it('does not store the invoice mapping when recording its payments fails', async () => {
    serve({ invoices: [invoice()], items: { '101': ITEMS }, clients: { '501': CLIENT }, payments: [payment()] });
    const context = createMockContext();
    const stores = useMemoryStores(context);
    (context.payments.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('Payments down'));

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: false, failed: 1, imported: 0, checkpointUpdated: false });
    expect(stores.mappings.has('invoice:101')).toBe(false);
  });

  it('imports at most 25 invoices per run', async () => {
    const invoices = Array.from({ length: 30 }, (_, i) => invoice({ id: String(300 + i), paid_amount: '0' }));
    serve({ invoices, clients: { '501': CLIENT } });
    const context = createMockContext();
    const stores = useMemoryStores(context);

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: true, imported: 25, checkpointUpdated: false });
    expect(result.message).toContain('More invoices follow in the next run.');
    expect(stores.state.has('billomat:invoiceSync')).toBe(false);
  });

  it('stops importing when the Billomat request quota runs low', async () => {
    serve({ invoices: [invoice()], clients: { '501': CLIENT }, rateLimitRemaining: 5 });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: true, processed: 0, imported: 0, checkpointUpdated: false });
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(context.logger.info).toHaveBeenCalledWith(
      'Stopping the Billomat import for this run; the rest follows in the next run.',
      { imported: 0, rateLimitRemaining: 5 }
    );
  });

  it('retries a rate-limited request and continues', async () => {
    serve({
      invoices: [invoice({ paid_amount: '0' })],
      items: { '101': ITEMS },
      clients: { '501': CLIENT },
      failures: { '/invoices': [429] },
    });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: true, imported: 1 });
    expect(requestedPaths().filter((path) => path.startsWith('/invoices?'))).toHaveLength(2);
  });

  it('fails the invoice instead of importing it without its PDF when the quota is exhausted', async () => {
    serve({
      invoices: [invoice({ paid_amount: '0' })],
      items: { '101': ITEMS },
      clients: { '501': CLIENT },
      failures: { '/invoices/101/pdf': [429, 429, 429] },
    });
    const context = createMockContext();
    useMemoryStores(context);

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: false, imported: 0, failed: 1, checkpointUpdated: false });
    expect(result.failures[0]!.reason).toContain('Billomat rate limit reached (HTTP 429)');
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
  });

  it('fails the run with a clear error when the API key is rejected', async () => {
    serve({ invoices: [], failures: { '/invoices': [401] } });
    const context = createMockContext();
    const stores = useMemoryStores(context);

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Billomat rejected the API key (HTTP 401)');
    expect(result.checkpointUpdated).toBe(false);
    expect(stores.state.size).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('fails the run when the Billomat ID is not configured', async () => {
    const context = createMockContext({ billomatId: undefined });
    useMemoryStores(context);

    const result = await pullInvoicesFromBillomat(SCHEDULE_INPUT, context);

    expect(result).toMatchObject({ success: false, error: 'The Billomat ID is not configured.' });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
