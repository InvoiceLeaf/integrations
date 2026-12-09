import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationContext, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { pullInvoicesFromWeclapp } from '../handlers/pullInvoicesFromWeclapp.js';
import type { WeclappIntegrationConfig } from '../types.js';
import { createMockContext, fakeResponse, jsonResponse, mockFetch, useMappingStore, weclappList } from './helpers.js';

const SCHEDULE_INPUT = { scheduledAt: '2026-12-09T10:40:00Z' } as ScheduleInput;
const PDF_BASE64 = 'JVBERi0xLjQgd2VjbGFwcA==';
const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;

const TAXES = [
  { id: 'tax-19', name: 'Umsatzsteuer 19%', taxValue: '19' },
  { id: 'tax-7', name: 'Umsatzsteuer 7%', taxValue: '7' },
];
const CURRENCIES = [
  { id: 'cur-eur', name: 'EUR', currencySymbol: '€' },
  { id: 'cur-usd', name: 'USD', currencySymbol: '$' },
];
const PARTY = {
  id: 'party-1',
  partyType: 'ORGANIZATION',
  company: 'Mustermann GmbH',
  email: 'buchhaltung@mustermann.test',
};

function invoice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: '4001',
    lastModifiedDate: T0,
    invoiceNumber: 'RE-1001',
    invoiceDate: Date.UTC(2026, 10, 20),
    dueDate: Date.UTC(2026, 11, 4),
    status: 'OPEN_ITEM_CREATED',
    salesInvoiceType: 'STANDARD_INVOICE',
    paymentStatus: 'OPEN',
    paid: false,
    customerId: 'party-1',
    recordCurrencyId: 'cur-eur',
    salesChannel: 'NET1',
    netAmount: '300.00',
    vatAmount: '45.00',
    grossAmount: '345.00',
    headerDiscount: '0',
    recordAddress: {
      company: 'Mustermann GmbH',
      street1: 'Hauptstr. 1',
      street2: 'Hinterhaus',
      zipcode: '10115',
      city: 'Berlin',
      countryCode: 'DE',
    },
    salesInvoiceItems: [
      {
        id: 'item-1',
        positionNumber: 1,
        title: 'Webdesign',
        quantity: '2.00',
        unitPrice: '100.00',
        netAmount: '200.00',
        grossAmount: '238.00',
        taxId: 'tax-19',
      },
      {
        id: 'item-2',
        positionNumber: 2,
        title: 'Fachbuch',
        quantity: '1',
        unitPrice: '100.00',
        netAmount: '100.00',
        grossAmount: '107.00',
        taxId: 'tax-7',
      },
      { id: 'item-3', positionNumber: 3, title: 'Hinweis', itemType: 'FREE_TEXT' },
    ],
    shippingCostItems: [],
    ...overrides,
  };
}

function openItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'oi-1',
    lastModifiedDate: T0,
    openItemNumber: 'OP-1',
    openItemType: 'DEBTOR',
    amount: '345.00',
    amountOpen: '345.00',
    amountPaid: '0.00',
    cleared: false,
    salesInvoiceId: '4001',
    paymentApplications: [],
    ...overrides,
  };
}

interface Routes {
  invoices?: (url: URL) => object;
  openItemsForInvoices?: (ids: string[]) => object;
  openItemsSince?: (url: URL) => object;
  pdf?: (id: string) => object;
  companyCurrency?: () => object;
}

/** Answer fetch calls by endpoint instead of by call order. */
function serve(routes: Routes): void {
  mockFetch.mockImplementation(async (rawUrl: string) => {
    const url = new URL(rawUrl);
    const path = url.pathname.replace('/webapp/api/v2', '');
    const pdf = /^\/salesInvoice\/id\/([^/]+)\/downloadLatestSalesInvoicePdf$/.exec(path);
    if (pdf) {
      return routes.pdf ? routes.pdf(pdf[1]!) : fakeResponse(PDF_BASE64);
    }
    switch (path) {
      case '/salesInvoice':
        return routes.invoices ? routes.invoices(url) : weclappList([]);
      case '/salesOpenItem': {
        const ids = url.searchParams.get('salesInvoiceId-in');
        if (ids) {
          return routes.openItemsForInvoices ? routes.openItemsForInvoices(JSON.parse(ids)) : weclappList([]);
        }
        return routes.openItemsSince ? routes.openItemsSince(url) : weclappList([]);
      }
      case '/tax':
        return weclappList(TAXES);
      case '/currency':
        return weclappList(CURRENCIES);
      case '/currency/companyCurrency':
        return routes.companyCurrency ? routes.companyCurrency() : jsonResponse({ result: CURRENCIES[0] });
      default:
        throw new Error(`Unexpected request ${rawUrl}`);
    }
  });
}

function requests(path: string): URL[] {
  return mockFetch.mock.calls
    .map((call) => new URL(String(call[0])))
    .filter((url) => url.pathname === `/webapp/api/v2${path}`);
}

function useStateStore(context: IntegrationContext<WeclappIntegrationConfig>): Map<string, unknown> {
  const store = new Map<string, unknown>();
  (context.state.get as ReturnType<typeof vi.fn>).mockImplementation(async (key: string) => store.get(key) ?? null);
  (context.state.set as ReturnType<typeof vi.fn>).mockImplementation(async (key: string, value: unknown) => {
    store.set(key, value);
  });
  return store;
}

function structuredInputs(context: IntegrationContext<WeclappIntegrationConfig>): Array<Record<string, unknown>> {
  return (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mock.calls.map(
    (call) => call[0] as Record<string, unknown>
  );
}

describe('pullInvoicesFromWeclapp', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('imports an issued sales invoice as a fully structured document', async () => {
    const context = createMockContext();
    serve({ invoices: () => weclappList([invoice()], { party: [PARTY] }) });

    const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith({
      source: 'weclapp',
      externalRef: 'weclapp:invoice:4001',
      description: 'Imported from weclapp invoice RE-1001',
      invoiceId: 'RE-1001',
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
          quantity: '2.00',
          unitAmount: '100.00',
          taxPercentage: 19,
          netAmount: '200.00',
          taxAmount: '38.00',
          totalAmount: '238.00',
        },
        {
          name: 'Fachbuch',
          quantity: '1',
          unitAmount: '100.00',
          taxPercentage: 7,
          netAmount: '100.00',
          taxAmount: '7.00',
          totalAmount: '107.00',
        },
      ],
      taxItems: [
        { name: 'Umsatzsteuer 19%', taxPercentage: 19, netAmount: '200.00', taxAmount: '38.00' },
        { name: 'Umsatzsteuer 7%', taxPercentage: 7, netAmount: '100.00', taxAmount: '7.00' },
      ],
      fileName: 'RE-1001.pdf',
      contentType: 'application/pdf',
      contentBase64: PDF_BASE64,
    });
    expect(context.data.importDocument).not.toHaveBeenCalled();
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        system: 'weclapp',
        entity: 'invoice',
        externalId: '4001',
        localId: 'imported-doc-1',
        metadata: expect.objectContaining({ currency: 'EUR', inCompanyCurrency: true, invoiceNumber: 'RE-1001' }),
      })
    );
    expect(context.data.patchDocumentIntegrationMeta).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: 'imported-doc-1', system: 'weclapp', externalId: '4001', status: 'synced' })
    );
  });

  it('sends the token and Accept headers and filters issued invoices server side', async () => {
    const context = createMockContext({ tenant: 'https://MeineFirma.weclapp.com/webapp/view/' });
    serve({ invoices: () => weclappList([invoice()], { party: [PARTY] }) });

    await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

    const [listUrl, listInit] = mockFetch.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(listUrl).toMatch(/^https:\/\/meinefirma\.weclapp\.com\/webapp\/api\/v2\/salesInvoice\?/);
    expect(listInit.headers).toEqual({
      AuthenticationToken: 'wc-token-123',
      Accept: 'application/json',
      'User-Agent': 'InvoiceLeaf-weclapp-integration',
    });
    const params = new URL(listUrl).searchParams;
    expect(params.get('status-in')).toBe('["DOCUMENT_CREATED","OPEN_ITEM_CREATED"]');
    expect(params.get('salesInvoiceType-ne')).toBe('CREDIT_NOTE');
    expect(params.get('sort')).toBe('lastModifiedDate');
    expect(params.get('includeReferencedEntities')).toBe('customerId');
    expect(params.get('pageSize')).toBe('100');
    expect(params.get('offset')).toBe('0');
    expect(Number(params.get('lastModifiedDate-gt'))).toBeGreaterThan(Date.now() - 90 * DAY_MS - 60_000);
    expect(Number(params.get('lastModifiedDate-gt'))).toBeLessThanOrEqual(Date.now() - 90 * DAY_MS);

    const pdfCall = mockFetch.mock.calls.find((call) => String(call[0]).includes('downloadLatestSalesInvoicePdf')) as [
      string,
      { headers: Record<string, string>; responseType?: string },
    ];
    expect(pdfCall[0]).toBe(
      'https://meinefirma.weclapp.com/webapp/api/v2/salesInvoice/id/4001/downloadLatestSalesInvoicePdf'
    );
    expect(pdfCall[1].headers.Accept).toBe('application/pdf');
    expect(pdfCall[1].headers.AuthenticationToken).toBe('wc-token-123');
    expect(pdfCall[1].responseType).toBe('base64');
    expect(context.credentials.getApiKey).toHaveBeenCalledWith('weclapp');
  });

  it('skips drafts, cancelled invoices and credit notes even when the API returns them', async () => {
    const context = createMockContext();
    serve({
      invoices: () =>
        weclappList([
          invoice({ id: '1', status: 'NEW' }),
          invoice({ id: '2', status: 'ENTRY_COMPLETED' }),
          invoice({ id: '3', status: 'CANCELLED' }),
          invoice({ id: '4', salesInvoiceType: 'CREDIT_NOTE' }),
        ]),
    });

    const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.skipped).toBe(4);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(requests('/salesInvoice/id/1/downloadLatestSalesInvoicePdf')).toHaveLength(0);
    expect(requests('/salesOpenItem').filter((url) => url.searchParams.has('salesInvoiceId-in'))).toHaveLength(0);
  });

  it('does not import an invoice again on the next run', async () => {
    const context = createMockContext();
    useMappingStore(context);
    serve({ invoices: () => weclappList([invoice()], { party: [PARTY] }) });

    const first = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);
    const second = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

    expect(first.imported).toBe(1);
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(1);
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(1);
  });

  it('creates a company once with the invoice address and reuses it through the customer mapping', async () => {
    const context = createMockContext();
    useMappingStore(context);
    serve({
      invoices: () =>
        weclappList([invoice({ id: '4001' }), invoice({ id: '4002', invoiceNumber: 'RE-1002', lastModifiedDate: T0 + 1 })], {
          party: [PARTY],
        }),
    });

    await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

    expect(context.data.createCompany).toHaveBeenCalledTimes(1);
    expect(context.data.createCompany).toHaveBeenCalledWith({
      name: 'Mustermann GmbH',
      email: 'buchhaltung@mustermann.test',
      street: 'Hauptstr. 1',
      addressLine2: 'Hinterhaus',
      zip: '10115',
      city: 'Berlin',
      countryIso: 'DE',
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'company', externalId: 'party-1', localId: 'company-new-1' })
    );
    expect(structuredInputs(context).map((input) => input.receiverId)).toEqual(['company-new-1', 'company-new-1']);
  });

  it('names a private customer after the person', async () => {
    const context = createMockContext();
    serve({
      invoices: () =>
        weclappList([invoice({ recordAddress: { firstName: 'Erika', lastName: 'Muster', city: 'Köln' } })], {
          party: [{ id: 'party-1', partyType: 'PERSON', firstName: 'Erika', lastName: 'Muster' }],
        }),
    });

    await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

    expect(context.data.createCompany).toHaveBeenCalledWith(expect.objectContaining({ name: 'Erika Muster', city: 'Köln' }));
  });

  it('uses the invoice totals for a single tax, adds shipping, and leaves out gross unit prices', async () => {
    const context = createMockContext();
    serve({
      invoices: () =>
        weclappList(
          [
            invoice({
              salesChannel: 'GROSS1',
              netAmount: '210.00',
              vatAmount: '39.90',
              grossAmount: '249.90',
              salesInvoiceItems: [
                { id: 'i1', title: 'Webdesign', quantity: '2', unitPrice: '119.00', netAmount: '200.00', grossAmount: '238.00', taxId: 'tax-19' },
              ],
              shippingCostItems: [{ id: 's1', unitPrice: '11.90', netAmount: '10.00', grossAmount: '11.90', taxId: 'tax-19' }],
            }),
          ],
          { party: [PARTY] }
        ),
    });

    await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

    expect(structuredInputs(context)[0]).toEqual(
      expect.objectContaining({
        lineItems: [
          expect.objectContaining({ name: 'Webdesign', unitAmount: undefined, netAmount: '200.00', taxAmount: '38.00' }),
          expect.objectContaining({ name: 'Shipping', unitAmount: undefined, netAmount: '10.00', taxAmount: '1.90' }),
        ],
        taxItems: [{ name: 'Umsatzsteuer 19%', taxPercentage: 19, netAmount: '210.00', taxAmount: '39.90' }],
      })
    );
  });

  it('leaves out the VAT breakdown when a header discount spreads across several taxes', async () => {
    const context = createMockContext();
    serve({ invoices: () => weclappList([invoice({ headerDiscount: '10' })], { party: [PARTY] }) });

    await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

    expect(structuredInputs(context)[0]!.taxItems).toBeUndefined();
  });

  it('imports without a file when the PDF download fails', async () => {
    const context = createMockContext();
    serve({
      invoices: () => weclappList([invoice()], { party: [PARTY] }),
      pdf: () => jsonResponse({ title: 'not found', status: 404 }, 404),
    });

    const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(1);
    expect(result.failed).toBe(0);
    expect(structuredInputs(context)[0]).toEqual(
      expect.objectContaining({ contentBase64: undefined, fileName: undefined, contentType: undefined })
    );
    expect(context.logger.warn).toHaveBeenCalled();
  });

  it('does not download the PDF when attaching is disabled', async () => {
    const context = createMockContext({ attachProviderPdf: false });
    serve({ invoices: () => weclappList([invoice()], { party: [PARTY] }) });

    await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

    expect(mockFetch.mock.calls.some((call) => String(call[0]).includes('downloadLatestSalesInvoicePdf'))).toBe(false);
  });

  it('pages with overlapping offsets and imports every invoice once', async () => {
    const context = createMockContext({ attachProviderPdf: false });
    useMappingStore(context);
    useStateStore(context);
    const all = Array.from({ length: 130 }, (_, i) =>
      invoice({ id: String(5000 + i), invoiceNumber: `RE-${5000 + i}`, lastModifiedDate: T0 + i })
    );
    serve({
      invoices: (url) => {
        const after = Number(url.searchParams.get('lastModifiedDate-gt'));
        const offset = Number(url.searchParams.get('offset'));
        const pageSize = Number(url.searchParams.get('pageSize'));
        const matching = all.filter((entry) => (entry.lastModifiedDate as number) > after);
        return weclappList(matching.slice(offset, offset + pageSize), { party: [PARTY] });
      },
    });

    const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

    expect(requests('/salesInvoice').map((url) => url.searchParams.get('offset'))).toEqual(['0', '95']);
    expect(result.processed).toBe(100);
    expect(result.imported).toBe(100);
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(100);
    // The rest follow on the next run.
    const second = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);
    expect(second.processed).toBe(30);
    expect(second.imported).toBe(30);
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(130);
  });

  describe('checkpoint', () => {
    it('advances to the newest processed change and continues from it', async () => {
      const context = createMockContext();
      const state = useStateStore(context);
      serve({
        invoices: () =>
          weclappList([invoice({ id: '1', lastModifiedDate: T0 }), invoice({ id: '2', lastModifiedDate: T0 + 5000 })], {
            party: [PARTY],
          }),
      });

      const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);
      await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(result.checkpointUpdated).toBe(true);
      expect(state.get('weclapp:invoicesLastModifiedAt')).toEqual({ lastModifiedDate: T0 + 5000 });
      expect(requests('/salesInvoice')[1]!.searchParams.get('lastModifiedDate-gt')).toBe(String(T0 + 5000));
    });

    it('stops before an invoice that failed so it is retried', async () => {
      const context = createMockContext();
      const state = useStateStore(context);
      serve({
        invoices: () =>
          weclappList(
            [
              invoice({ id: '1', lastModifiedDate: T0 }),
              invoice({ id: '2', lastModifiedDate: T0 + 1000 }),
              invoice({ id: '3', lastModifiedDate: T0 + 2000 }),
            ],
            { party: [PARTY] }
          ),
      });
      (context.data.createStructuredDocument as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({ documentId: 'doc-1', duplicate: false })
        .mockRejectedValueOnce(new Error('storage unavailable'))
        .mockResolvedValueOnce({ documentId: 'doc-3', duplicate: false });

      const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.imported).toBe(2);
      expect(result.failures).toEqual([{ externalId: '2', reason: 'storage unavailable' }]);
      expect(state.get('weclapp:invoicesLastModifiedAt')).toEqual({ lastModifiedDate: T0 });
    });

    it('stops at the per-run limit and continues after the last processed change', async () => {
      const context = createMockContext({ maxInvoicesPerRun: 2 });
      const state = useStateStore(context);
      serve({
        invoices: () =>
          weclappList(
            [
              invoice({ id: '1', lastModifiedDate: T0 }),
              invoice({ id: '2', lastModifiedDate: T0 + 1000 }),
              invoice({ id: '3', lastModifiedDate: T0 + 2000 }),
            ],
            { party: [PARTY] }
          ),
      });

      const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(result.processed).toBe(2);
      expect(structuredInputs(context).map((input) => input.externalRef)).toEqual([
        'weclapp:invoice:1',
        'weclapp:invoice:2',
      ]);
      expect(state.get('weclapp:invoicesLastModifiedAt')).toEqual({ lastModifiedDate: T0 + 1000 });
    });

    it('does not split invoices with the same change time across runs', async () => {
      const context = createMockContext({ maxInvoicesPerRun: 2 });
      const state = useStateStore(context);
      serve({
        invoices: () =>
          weclappList(
            [
              invoice({ id: '1', lastModifiedDate: T0 }),
              invoice({ id: '2', lastModifiedDate: T0 + 1000 }),
              invoice({ id: '3', lastModifiedDate: T0 + 1000 }),
              invoice({ id: '4', lastModifiedDate: T0 + 2000 }),
            ],
            { party: [PARTY] }
          ),
      });

      const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(result.processed).toBe(3);
      expect(state.get('weclapp:invoicesLastModifiedAt')).toEqual({ lastModifiedDate: T0 + 1000 });
    });
  });

  describe('payments', () => {
    it('records the payments already applied when the invoice is imported', async () => {
      const context = createMockContext();
      const store = useMappingStore(context);
      serve({
        invoices: () => weclappList([invoice()], { party: [PARTY] }),
        openItemsForInvoices: (ids) =>
          weclappList(
            ids.includes('4001')
              ? [
                  openItem({
                    amountOpen: '100.00',
                    amountPaid: '245.00',
                    paymentApplications: [
                      { id: 'pa-1', createdDate: Date.UTC(2026, 10, 25, 9), amountApplied: '145.00' },
                      { id: 'pa-2', createdDate: Date.UTC(2026, 10, 28, 9), amountApplied: '100.00' },
                    ],
                  }),
                  // An open item of another invoice must be ignored.
                  openItem({ id: 'oi-x', salesInvoiceId: '9999', paymentApplications: [{ id: 'pa-x', amountApplied: '5.00' }] }),
                ]
              : []
          ),
      });
      (context.data.createStructuredDocument as ReturnType<typeof vi.fn>).mockResolvedValue({
        documentId: 'doc-4001',
        duplicate: false,
      });
      (context.payments.create as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({ paymentId: 'payment-1', duplicate: false, status: 'MATCHED' })
        .mockResolvedValueOnce({ paymentId: 'payment-2', duplicate: false, status: 'MATCHED' });

      const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(result.paymentsRecorded).toBe(2);
      expect(structuredInputs(context)[0]).toEqual(expect.objectContaining({ amountDue: '100.00' }));
      expect((context.payments.create as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0])).toEqual([
        {
          paymentDate: '2026-11-25',
          amount: '145.00',
          currency: 'EUR',
          direction: 'INCOMING',
          reference: 'weclapp open item OP-1',
          externalRef: 'weclapp:payment:pa-1',
          allocations: [{ documentId: 'doc-4001', amount: '145.00' }],
        },
        expect.objectContaining({
          paymentDate: '2026-11-28',
          amount: '100.00',
          externalRef: 'weclapp:payment:pa-2',
          allocations: [{ documentId: 'doc-4001', amount: '100.00' }],
        }),
      ]);
      expect(store.get('weclapp|payment|pa-1')?.localId).toBe('payment-1');
      expect(requests('/salesOpenItem')[0]!.searchParams.get('salesInvoiceId-in')).toBe('["4001"]');
    });

    it('records payments applied after the import from changed open items, once', async () => {
      const context = createMockContext();
      const store = useMappingStore(context);
      useStateStore(context);
      store.set('weclapp|invoice|4001', {
        system: 'weclapp',
        entity: 'invoice',
        localId: 'doc-4001',
        externalId: '4001',
        metadata: { currency: 'EUR', inCompanyCurrency: true },
      });
      serve({
        openItemsSince: () =>
          weclappList([
            openItem({
              lastModifiedDate: T0 + 10,
              paymentApplications: [{ id: 'pa-7', createdDate: Date.UTC(2026, 11, 2, 9), amountApplied: '345.00' }],
            }),
            openItem({
              id: 'oi-other',
              salesInvoiceId: '777',
              lastModifiedDate: T0 + 20,
              paymentApplications: [{ id: 'pa-8', amountApplied: '50.00' }],
            }),
          ]),
      });

      const first = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);
      const second = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(first.openItemsProcessed).toBe(2);
      expect(first.paymentsRecorded).toBe(1);
      expect(second.paymentsRecorded).toBe(0);
      expect(context.payments.create).toHaveBeenCalledTimes(1);
      expect(context.payments.create).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentDate: '2026-12-02',
          amount: '345.00',
          externalRef: 'weclapp:payment:pa-7',
          allocations: [{ documentId: 'doc-4001', amount: '345.00' }],
        })
      );
      const openItemQueries = requests('/salesOpenItem').filter((url) => url.searchParams.has('lastModifiedDate-gt'));
      expect(openItemQueries[1]!.searchParams.get('lastModifiedDate-gt')).toBe(String(T0 + 20));
    });

    it('records nothing for invoices in a foreign currency', async () => {
      const context = createMockContext();
      serve({
        invoices: () => weclappList([invoice({ recordCurrencyId: 'cur-usd' })], { party: [PARTY] }),
        openItemsForInvoices: () =>
          weclappList([openItem({ paymentApplications: [{ id: 'pa-1', createdDate: T0, amountApplied: '345.00' }] })]),
      });

      const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(result.imported).toBe(1);
      expect(structuredInputs(context)[0]).toEqual(expect.objectContaining({ currency: 'USD' }));
      expect(context.payments.create).not.toHaveBeenCalled();
    });

    it('ignores payment applications without a positive amount', async () => {
      const context = createMockContext();
      serve({
        invoices: () => weclappList([invoice()], { party: [PARTY] }),
        openItemsForInvoices: () =>
          weclappList([
            openItem({
              paymentApplications: [
                { id: 'pa-0', createdDate: T0, amountApplied: '0.00' },
                { id: 'pa-neg', createdDate: T0, amountApplied: '-20.00' },
              ],
            }),
          ]),
      });

      const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(result.paymentsRecorded).toBe(0);
      expect(context.payments.create).not.toHaveBeenCalled();
    });

    it('keeps the open item checkpoint before an open item that failed', async () => {
      const context = createMockContext();
      const state = useStateStore(context);
      (context.mappings.findByExternal as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('mapping service down'));
      serve({ openItemsSince: () => weclappList([openItem({ lastModifiedDate: T0 + 10 })]) });

      const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.failures).toEqual([{ externalId: 'openItem:oi-1', reason: 'mapping service down' }]);
      expect(state.has('weclapp:openItemsLastModifiedAt')).toBe(false);
    });
  });

  describe('errors', () => {
    it('fails the run with a clear message on 401 without retrying', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue(
        jsonResponse({ type: '/webapp/view/api/errors.html#!/errors/unauthorized', title: 'unauthorized', status: 401 }, 401)
      );

      const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.error).toContain('status 401: unauthorized');
      expect(result.error).toContain('Check the API token and the tenant name');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('retries a 429 response and then succeeds', async () => {
      const context = createMockContext();
      let first = true;
      serve({
        invoices: () => {
          if (first) {
            first = false;
            return fakeResponse('Too Many Requests', 429);
          }
          return weclappList([]);
        },
      });

      const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(result.success).toBe(true);
      expect(requests('/salesInvoice')).toHaveLength(2);
    });

    it('fails before any request when the tenant is missing', async () => {
      const context = createMockContext({ tenant: undefined });

      const result = await pullInvoicesFromWeclapp(SCHEDULE_INPUT, context);

      expect(result.success).toBe(false);
      expect(result.error).toContain('tenant');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
