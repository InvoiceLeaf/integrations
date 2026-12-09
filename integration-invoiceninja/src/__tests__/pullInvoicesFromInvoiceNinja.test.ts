import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationContext, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { pullInvoicesFromInvoiceNinja } from '../handlers/pullInvoicesFromInvoiceNinja.js';
import type { InvoiceNinjaIntegrationConfig } from '../types.js';
import {
  createMockContext,
  fakeResponse,
  fetchedUrls,
  jsonResponse,
  mockFetch,
  ninjaList,
  routeFetch,
} from './helpers.js';

const SCHEDULE_INPUT: ScheduleInput = { scheduledTime: '2026-12-09T10:45:00Z' };
const PDF_BASE64 = 'JVBERi0xLjQKZmFrZS1wZGY=';
const LIST = '/api/v1/invoices?';
/** Recent enough to fall inside the default 90 day lookback. */
const T0 = Math.floor(Date.now() / 1000) - 3600;

const STATICS = {
  currencies: [
    { id: '1', code: 'USD', precision: 2 },
    { id: '3', code: 'EUR', precision: 2 },
    { id: '11', code: 'JPY', precision: 0 },
  ],
  countries: [
    { id: 40, iso_3166_2: 'AT' },
    { id: 276, iso_3166_2: 'DE' },
  ],
};

function ninjaClient(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'Cl1',
    name: 'Acme GmbH',
    display_name: 'Acme GmbH',
    website: 'https://acme.test',
    phone: '+43 1 234',
    address1: 'Ring 1',
    address2: '',
    city: 'Wien',
    state: '',
    postal_code: '1010',
    country_id: '40',
    vat_number: 'ATU12345678',
    settings: { currency_id: '3' },
    contacts: [{ first_name: 'Jo', last_name: 'Doe', email: 'billing@acme.test', is_primary: true }],
    ...overrides,
  };
}

/** 2 x 50.00 at 19% plus 1 x 90.00 at 7%: net 190.00, tax 25.30, total 215.30. */
function invoice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'Inv1',
    number: 'RE-2026-001',
    status_id: '2',
    date: '2026-11-02',
    due_date: '2026-11-16',
    amount: 215.3,
    balance: 215.3,
    total_taxes: 25.3,
    uses_inclusive_taxes: false,
    discount: 0,
    tax_name1: '',
    tax_rate1: 0,
    tax_name2: '',
    tax_rate2: 0,
    tax_name3: '',
    tax_rate3: 0,
    custom_surcharge1: 0,
    custom_surcharge2: 0,
    custom_surcharge3: 0,
    custom_surcharge4: 0,
    client_id: 'Cl1',
    updated_at: T0 + 100,
    archived_at: 0,
    is_deleted: false,
    line_items: [
      {
        product_key: 'Consulting',
        notes: 'November',
        quantity: 2,
        cost: 50,
        tax_name1: 'USt',
        tax_rate1: 19,
        tax_name2: '',
        tax_rate2: 0,
        line_total: 100,
        gross_line_total: 119,
        tax_amount: 19,
      },
      {
        product_key: 'Handbook',
        notes: '',
        quantity: 1,
        cost: 90,
        tax_name1: 'USt',
        tax_rate1: 7,
        line_total: 90,
        gross_line_total: 96.3,
        tax_amount: 6.3,
      },
    ],
    client: ninjaClient(),
    payments: [],
    ...overrides,
  };
}

function payment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'Pay1',
    number: '0001',
    amount: 215.3,
    refunded: 0,
    date: '2026-11-10',
    status_id: '4',
    is_deleted: false,
    transaction_reference: 'SEPA 4711',
    currency_id: '3',
    created_at: T0 + 50,
    paymentables: [{ id: 'pb1', invoice_id: 'Inv1', payment_id: 'Pay1', amount: 215.3, refunded: 0, archived_at: 0 }],
    ...overrides,
  };
}

function standardRoutes(invoices: object[] | object): void {
  routeFetch({
    [LIST]: Array.isArray(invoices) ? ninjaList(invoices) : invoices,
    '/api/v1/statics': jsonResponse(STATICS),
    '/download': fakeResponse(PDF_BASE64),
  });
}

/** Answers `findByExternal` from a list of existing mappings. */
function withMappings(
  context: IntegrationContext<InvoiceNinjaIntegrationConfig>,
  mappings: Array<{ entity: string; externalId: string; localId: string }>
): void {
  (context.mappings.findByExternal as ReturnType<typeof vi.fn>).mockImplementation(
    async (input: { entity: string; externalId: string }) => {
      const found = mappings.find((m) => m.entity === input.entity && m.externalId === input.externalId);
      return found ? { system: 'invoiceninja', ...found } : null;
    }
  );
}

function listCalls(): URLSearchParams[] {
  return fetchedUrls()
    .filter((url) => url.includes(LIST))
    .map((url) => new URLSearchParams(url.slice(url.indexOf('?') + 1)));
}

describe('pullInvoicesFromInvoiceNinja', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('imports a sent invoice as a fully structured receivable document', async () => {
    const context = createMockContext();
    standardRoutes([invoice()]);

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith({
      source: 'invoiceninja',
      externalRef: 'invoiceninja:invoice:Inv1',
      description: 'Imported from Invoice Ninja invoice RE-2026-001',
      invoiceId: 'RE-2026-001',
      invoiceDate: '2026-11-02',
      dueDate: '2026-11-16',
      currency: 'EUR',
      accountingType: 'RECEIVABLE',
      receiverId: 'company-new-1',
      netAmount: '190.00',
      taxAmount: '25.30',
      totalAmount: '215.30',
      amountDue: '215.30',
      lineItems: [
        {
          name: 'Consulting: November',
          quantity: 2,
          unitAmount: '50',
          taxPercentage: 19,
          netAmount: '100.00',
          taxAmount: '19.00',
          totalAmount: '119.00',
        },
        {
          name: 'Handbook',
          quantity: 1,
          unitAmount: '90',
          taxPercentage: 7,
          netAmount: '90.00',
          taxAmount: '6.30',
          totalAmount: '96.30',
        },
      ],
      taxItems: [
        { name: 'USt', taxPercentage: 19, netAmount: '100.00', taxAmount: '19.00' },
        { name: 'USt', taxPercentage: 7, netAmount: '90.00', taxAmount: '6.30' },
      ],
      fileName: 'RE-2026-001.pdf',
      contentType: 'application/pdf',
      contentBase64: PDF_BASE64,
    });
    expect(context.data.importDocument).not.toHaveBeenCalled();
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'invoice', externalId: 'Inv1', localId: 'imported-doc-1' })
    );
    expect(context.data.patchDocumentIntegrationMeta).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: 'imported-doc-1', system: 'invoiceninja', status: 'synced' })
    );
    // Statics are loaded once, after the list, only because an invoice is imported.
    expect(fetchedUrls()).toEqual([
      expect.stringContaining(LIST),
      'https://invoicing.co/api/v1/statics',
      'https://invoicing.co/api/v1/invoices/Inv1/download',
    ]);
  });

  it('creates the customer as a company with its contact, address and VAT id', async () => {
    const context = createMockContext();
    standardRoutes([invoice()]);

    await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(context.data.listCompanies).toHaveBeenCalledWith({ query: 'billing@acme.test', limit: 10 });
    expect(context.data.createCompany).toHaveBeenCalledWith({
      name: 'Acme GmbH',
      email: 'billing@acme.test',
      phone: '+43 1 234',
      url: 'https://acme.test',
      street: 'Ring 1',
      zip: '1010',
      city: 'Wien',
      countryIso: 'AT',
      vatId: 'ATU12345678',
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'company', externalId: 'Cl1', localId: 'company-new-1' })
    );
  });

  it('reuses the company mapped to the Invoice Ninja client', async () => {
    const context = createMockContext();
    withMappings(context, [{ entity: 'company', externalId: 'Cl1', localId: 'company-77' }]);
    standardRoutes([invoice()]);

    await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(context.data.createCompany).not.toHaveBeenCalled();
    expect(context.data.listCompanies).not.toHaveBeenCalled();
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({ receiverId: 'company-77' })
    );
  });

  it('maps the client to an existing InvoiceLeaf company with the same email', async () => {
    const context = createMockContext();
    (context.data.listCompanies as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      items: [{ id: 'company-existing', name: 'ACME', email: 'Billing@Acme.test', lastUpdate: 0, created: 0 }],
      total: 1,
      page: 1,
      limit: 10,
      hasMore: false,
    });
    standardRoutes([invoice()]);

    await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(context.data.createCompany).not.toHaveBeenCalled();
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'company', externalId: 'Cl1', localId: 'company-existing' })
    );
  });

  it('imports the invoice without a file when the PDF download fails', async () => {
    const context = createMockContext();
    routeFetch({
      [LIST]: ninjaList([invoice()]),
      '/api/v1/statics': jsonResponse(STATICS),
      '/download': jsonResponse({ message: 'Not found' }, 404),
    });

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    const input = (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(input.contentBase64).toBeUndefined();
    expect(input.fileName).toBeUndefined();
    expect(input.contentType).toBeUndefined();
    expect(context.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('PDF download failed'),
      expect.objectContaining({ invoiceId: 'Inv1' })
    );
  });

  it('does not download the PDF when attaching it is turned off', async () => {
    const context = createMockContext({ attachInvoicePdf: false });
    standardRoutes([invoice()]);

    await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(fetchedUrls().some((url) => url.includes('/download'))).toBe(false);
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({ contentBase64: undefined })
    );
  });

  it('skips drafts, cancelled, reversed, archived and deleted invoices', async () => {
    const context = createMockContext();
    standardRoutes([
      invoice({ id: 'Draft', status_id: '1', updated_at: T0 + 101 }),
      invoice({ id: 'Cancelled', status_id: '5', updated_at: T0 + 102 }),
      invoice({ id: 'Reversed', status_id: '6', updated_at: T0 + 103 }),
      invoice({ id: 'Archived', status_id: '4', archived_at: T0, updated_at: T0 + 104 }),
      invoice({ id: 'Deleted', status_id: '2', is_deleted: true, updated_at: T0 + 105 }),
    ]);

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(0);
    expect(result.skipped).toBe(5);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(context.state.set).toHaveBeenCalledWith('invoiceninja:invoicesCheckpoint', { lastUpdatedAt: T0 + 105 });
  });

  it('does not import an invoice twice', async () => {
    const context = createMockContext();
    withMappings(context, [{ entity: 'invoice', externalId: 'Inv1', localId: 'doc-1' }]);
    standardRoutes([invoice()]);

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(0);
    expect(result.skipped).toBe(1);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(fetchedUrls()).toHaveLength(1);
  });

  it('records the payment of a paid invoice once, allocated to the new document', async () => {
    const context = createMockContext();
    standardRoutes([
      invoice({
        status_id: '4',
        balance: 0,
        payments: [
          payment({
            amount: 300,
            paymentables: [
              { id: 'pb1', invoice_id: 'Inv1', payment_id: 'Pay1', amount: 215.3, refunded: 0, archived_at: 0 },
              { id: 'pb2', invoice_id: 'Inv2', payment_id: 'Pay1', amount: 84.7, refunded: 0, archived_at: 0 },
            ],
          }),
        ],
      }),
    ]);

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.paymentsRecorded).toBe(1);
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(expect.objectContaining({ amountDue: '0.00' }));
    expect(context.payments.create).toHaveBeenCalledTimes(1);
    expect(context.payments.create).toHaveBeenCalledWith({
      paymentDate: '2026-11-10',
      amount: '215.30',
      currency: 'EUR',
      direction: 'INCOMING',
      reference: 'SEPA 4711',
      externalRef: 'invoiceninja:payment:Pay1:Inv1',
      allocations: [{ documentId: 'imported-doc-1', amount: '215.30' }],
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'payment', externalId: 'Pay1:Inv1', localId: 'payment-1' })
    );
  });

  it('subtracts refunds and skips deleted, cancelled, failed and fully refunded payments', async () => {
    const context = createMockContext();
    const applied = (paymentId: string, amount: number, refunded = 0) => [
      { id: `pb-${paymentId}`, invoice_id: 'Inv1', payment_id: paymentId, amount, refunded, archived_at: 0 },
    ];
    standardRoutes([
      invoice({
        status_id: '3',
        balance: 155.3,
        payments: [
          payment({ id: 'Refunded', number: '0002', transaction_reference: '', status_id: '5', paymentables: applied('Refunded', 100, 40) }),
          payment({ id: 'Deleted', is_deleted: true, paymentables: applied('Deleted', 10) }),
          payment({ id: 'Cancelled', status_id: '2', paymentables: applied('Cancelled', 10) }),
          payment({ id: 'Failed', status_id: '3', paymentables: applied('Failed', 10) }),
          payment({ id: 'AllBack', status_id: '6', paymentables: applied('AllBack', 50, 50) }),
          payment({ id: 'OtherInvoice', paymentables: [{ id: 'pbx', invoice_id: 'Inv9', amount: 10, refunded: 0 }] }),
        ],
      }),
    ]);

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.paymentsRecorded).toBe(1);
    expect(context.payments.create).toHaveBeenCalledTimes(1);
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: '60.00',
        reference: 'Invoice Ninja payment 0002',
        externalRef: 'invoiceninja:payment:Refunded:Inv1',
      })
    );
  });

  it('records a payment added later to an already imported invoice, once', async () => {
    const context = createMockContext();
    withMappings(context, [{ entity: 'invoice', externalId: 'Inv1', localId: 'doc-55' }]);
    standardRoutes([invoice({ status_id: '4', balance: 0, payments: [payment()] })]);

    const first = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(first.imported).toBe(0);
    expect(first.paymentsRecorded).toBe(1);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: '215.30', allocations: [{ documentId: 'doc-55', amount: '215.30' }] })
    );

    withMappings(context, [
      { entity: 'invoice', externalId: 'Inv1', localId: 'doc-55' },
      { entity: 'payment', externalId: 'Pay1:Inv1', localId: 'payment-1' },
    ]);
    const second = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(second.paymentsRecorded).toBe(0);
    expect(context.payments.create).toHaveBeenCalledTimes(1);
  });

  it('uses the lookback window on the first run and the stored checkpoint afterwards', async () => {
    const context = createMockContext({ initialSyncLookbackDays: 7 });
    standardRoutes([]);
    const before = Math.floor(Date.now() / 1000);

    await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    const firstFrom = Number(listCalls()[0]!.get('updated_at'));
    expect(firstFrom).toBeGreaterThanOrEqual(before - 7 * 86400);
    expect(firstFrom).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) - 7 * 86400);
    expect(context.state.set).not.toHaveBeenCalled();

    mockFetch.mockClear();
    (context.state.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ lastUpdatedAt: T0 });
    await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(listCalls()[0]!.get('updated_at')).toBe(String(T0));
  });

  it('advances the checkpoint to the newest processed change', async () => {
    const context = createMockContext();
    standardRoutes([
      invoice({ id: 'A', updated_at: T0 + 100 }),
      invoice({ id: 'B', updated_at: T0 + 200 }),
      invoice({ id: 'C', updated_at: T0 + 300 }),
    ]);

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(3);
    expect(result.checkpointUpdated).toBe(true);
    expect(context.state.set).toHaveBeenCalledWith('invoiceninja:invoicesCheckpoint', { lastUpdatedAt: T0 + 300 });
  });

  it('keeps the checkpoint before a failed invoice and still imports the others', async () => {
    const context = createMockContext();
    (context.data.createStructuredDocument as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ documentId: 'doc-a', duplicate: false })
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValueOnce({ documentId: 'doc-c', duplicate: false });
    standardRoutes([
      invoice({ id: 'A', updated_at: T0 + 100 }),
      invoice({ id: 'B', updated_at: T0 + 200 }),
      invoice({ id: 'C', updated_at: T0 + 300 }),
    ]);

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.imported).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.failures).toEqual([{ externalId: 'B', reason: 'storage unavailable' }]);
    expect(context.state.set).toHaveBeenCalledWith('invoiceninja:invoicesCheckpoint', { lastUpdatedAt: T0 + 100 });
  });

  it('stops at the per-run import limit and continues from there next run', async () => {
    const context = createMockContext({ maxInvoicesPerRun: 1 });
    standardRoutes([
      invoice({ id: 'A', updated_at: T0 + 100 }),
      invoice({ id: 'B', updated_at: T0 + 200 }),
    ]);

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(1);
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(1);
    expect(context.state.set).toHaveBeenCalledWith('invoiceninja:invoicesCheckpoint', { lastUpdatedAt: T0 + 100 });
    expect(listCalls()).toHaveLength(1);
  });

  it('after a full page, lists again from page 1 with the advanced checkpoint', async () => {
    const context = createMockContext({ attachInvoicePdf: false });
    const fullPage = Array.from({ length: 50 }, (_, i) => invoice({ id: `Old${i}`, updated_at: T0 + i }));
    withMappings(
      context,
      fullPage.map((entry) => ({ entity: 'invoice', externalId: String(entry.id), localId: `doc-${String(entry.id)}` }))
    );
    routeFetch({
      [LIST]: [
        ninjaList(fullPage),
        // The newest invoice of page 1 comes back (same timestamp) along with a new one.
        ninjaList([fullPage[49]!, invoice({ id: 'New', updated_at: T0 + 500 })]),
      ],
      '/api/v1/statics': jsonResponse(STATICS),
    });

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    const calls = listCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.get('updated_at')).toBe(String(T0 + 49));
    expect(calls[1]!.get('page')).toBe('1');
    expect(result.processed).toBe(51);
    expect(result.skipped).toBe(50);
    expect(result.imported).toBe(1);
    expect(context.state.set).toHaveBeenCalledWith('invoiceninja:invoicesCheckpoint', { lastUpdatedAt: T0 + 500 });
  });

  it('reads the next page while a full page shares one timestamp', async () => {
    const context = createMockContext({ attachInvoicePdf: false });
    const sameSecond = Array.from({ length: 50 }, (_, i) => invoice({ id: `Same${i}`, updated_at: T0 }));
    withMappings(
      context,
      sameSecond.map((entry) => ({ entity: 'invoice', externalId: String(entry.id), localId: `doc-${String(entry.id)}` }))
    );
    (context.state.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ lastUpdatedAt: T0 });
    routeFetch({ [LIST]: [ninjaList(sameSecond), ninjaList([])] });

    await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    const calls = listCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.get('updated_at')).toBe(String(T0));
    expect(calls[1]!.get('page')).toBe('2');
  });

  it('fails the run on 401 without moving the checkpoint', async () => {
    const context = createMockContext();
    routeFetch({ [LIST]: jsonResponse({ message: 'Invalid token' }, 401) });

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe('Invoice Ninja API request failed with status 401: Invalid token');
    expect(context.state.set).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries the invoice list after a 429', async () => {
    const context = createMockContext();
    routeFetch({
      [LIST]: [jsonResponse({ message: 'Too Many Attempts.' }, 429), ninjaList([invoice()])],
      '/api/v1/statics': jsonResponse(STATICS),
      '/download': fakeResponse(PDF_BASE64),
    });

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    expect(listCalls()).toHaveLength(2);
  });

  it('refuses an invalid Invoice Ninja URL before any request', async () => {
    const context = createMockContext({ baseUrl: 'https://ninja.example.com/../../admin' });

    const result = await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('HTTPS address without a path');
    expect(mockFetch).not.toHaveBeenCalled();
    expect(context.credentials.getApiKey).not.toHaveBeenCalled();
  });

  it('calls a self-hosted installation at its own address', async () => {
    const context = createMockContext({ baseUrl: 'https://ninja.example.com' });
    standardRoutes([invoice()]);

    await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

    expect(fetchedUrls().every((url) => url.startsWith('https://ninja.example.com/api/v1/'))).toBe(true);
  });

  describe('amounts and taxes', () => {
    it('splits inclusive-tax lines into net and tax', async () => {
      const context = createMockContext();
      standardRoutes([
        invoice({
          uses_inclusive_taxes: true,
          amount: 119.99,
          balance: 119.99,
          total_taxes: 19.16,
          line_items: [
            {
              product_key: '',
              notes: 'Workshop',
              quantity: 1,
              cost: 119.99,
              tax_name1: 'MwSt',
              tax_rate1: 19,
              line_total: 119.99,
              gross_line_total: 119.99,
              tax_amount: 19.16,
            },
          ],
        }),
      ]);

      await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

      expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          netAmount: '100.83',
          taxAmount: '19.16',
          totalAmount: '119.99',
          lineItems: [
            expect.objectContaining({ name: 'Workshop', netAmount: '100.83', taxAmount: '19.16', totalAmount: '119.99' }),
          ],
          taxItems: [{ name: 'MwSt', taxPercentage: 19, netAmount: '100.83', taxAmount: '19.16' }],
        })
      );
    });

    it('sends one tax item for a tax set on the invoice itself', async () => {
      const context = createMockContext();
      standardRoutes([
        invoice({
          tax_name1: 'MwSt',
          tax_rate1: 20,
          discount: 10,
          amount: 108,
          balance: 108,
          total_taxes: 18,
          line_items: [{ product_key: 'Service', notes: '', quantity: 1, cost: 100, line_total: 100, gross_line_total: 100, tax_amount: 0 }],
        }),
      ]);

      await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

      const input = (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(input.taxItems).toEqual([{ name: 'MwSt', taxPercentage: 20, netAmount: '90.00', taxAmount: '18.00' }]);
      expect(input.lineItems[0].taxPercentage).toBeUndefined();
    });

    it('leaves the tax breakdown out when it cannot be exact', async () => {
      const context = createMockContext();
      standardRoutes([
        invoice({
          amount: 113,
          balance: 113,
          total_taxes: 13,
          line_items: [
            {
              product_key: 'Service',
              quantity: 1,
              cost: 100,
              tax_name1: 'GST',
              tax_rate1: 5,
              tax_name2: 'PST',
              tax_rate2: 8,
              line_total: 100,
              gross_line_total: 113,
              tax_amount: 13,
            },
          ],
        }),
      ]);

      await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

      const input = (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(input.taxItems).toBeUndefined();
      expect(input.lineItems[0].taxPercentage).toBe(13);
      expect(input.taxAmount).toBe('13.00');
    });

    it('marks untaxed lines with 0% and sends no tax items', async () => {
      const context = createMockContext();
      standardRoutes([
        invoice({
          amount: 500,
          balance: 500,
          total_taxes: 0,
          line_items: [{ product_key: 'Kleinunternehmer', quantity: 1, cost: 500, line_total: 500, gross_line_total: 500, tax_amount: 0 }],
        }),
      ]);

      await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

      const input = (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(input.taxItems).toBeUndefined();
      expect(input.lineItems[0].taxPercentage).toBe(0);
      expect(input.netAmount).toBe('500.00');
      expect(input.taxAmount).toBe('0.00');
    });

    it('uses the precision of the client currency', async () => {
      const context = createMockContext();
      standardRoutes([
        invoice({
          client: ninjaClient({ settings: { currency_id: '11' } }),
          amount: 11000,
          balance: 11000,
          total_taxes: 1000,
          line_items: [{ product_key: 'Item', quantity: 1, cost: 10000, tax_name1: 'JCT', tax_rate1: 10, line_total: 10000, gross_line_total: 11000, tax_amount: 1000 }],
        }),
      ]);

      await pullInvoicesFromInvoiceNinja(SCHEDULE_INPUT, context);

      expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
        expect.objectContaining({ currency: 'JPY', netAmount: '10000', taxAmount: '1000', totalAmount: '11000' })
      );
    });
  });
});
