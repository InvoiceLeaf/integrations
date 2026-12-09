import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MappingRecord, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { pullInvoicesFromEasybill } from '../handlers/pullInvoicesFromEasybill.js';
import type { EasybillInvoiceSyncState } from '../types.js';
import { createMockContext, easybillList, fakeResponse, fetchedUrl, jsonResponse, mockFetch } from './helpers.js';

const SCHEDULE_INPUT = { scheduledAt: '2026-12-09T13:20:00Z' } as ScheduleInput;
const PDF_BASE64 = 'JVBERi1mYWtlLXBkZg==';

type MockFn = ReturnType<typeof vi.fn>;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysFromToday(days: number): string {
  const date = new Date(`${today()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function invoice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1001,
    type: 'INVOICE',
    is_draft: false,
    number: 'RE-1001',
    title: null,
    document_date: '2026-11-20',
    due_date: '2026-12-04',
    edited_at: '2026-11-20 10:15:00',
    currency: 'EUR',
    amount: 11900,
    amount_net: 10000,
    paid_amount: 0,
    paid_at: null,
    cancel_id: null,
    customer_id: 501,
    customer_snapshot: {
      id: 501,
      number: 'K-501',
      company_name: 'Acme GmbH',
      first_name: 'Max',
      last_name: 'Mustermann',
      emails: ['billing@acme.test'],
      street: 'Musterstr. 1',
      zip_code: '10115',
      city: 'Berlin',
      country: 'DE',
      vat_identifier: 'DE123456789',
    },
    items: [
      {
        type: 'POSITION',
        number: 'ART-1',
        description: 'Consulting',
        quantity: 2,
        single_price_net: 5000,
        vat_percent: 19,
        total_price_net: 10000,
        total_price_gross: 11900,
      },
      { type: 'TEXT', description: 'Thank you for your order' },
      {
        type: 'POSITION_NOCALC',
        description: 'Free sample',
        quantity: 1,
        single_price_net: 1000,
        vat_percent: 19,
        total_price_net: 1000,
        total_price_gross: 1190,
      },
    ],
    ...overrides,
  };
}

function payment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 9001,
    document_id: 1001,
    amount: 11900,
    payment_at: '2026-11-25',
    type: 'Überweisung',
    provider: '',
    reference: 'SEPA-REF-1',
    notice: '',
    ...overrides,
  };
}

/** findByExternal returns these records, keyed by `${entity}:${externalId}`. */
function withMappings(context: ReturnType<typeof createMockContext>, records: Record<string, Partial<MappingRecord>>): void {
  (context.mappings.findByExternal as MockFn).mockImplementation(
    async (input: { entity: string; externalId: string }) => {
      const record = records[`${input.entity}:${input.externalId}`];
      return record ? { system: 'easybill', entity: input.entity, externalId: input.externalId, ...record } : null;
    }
  );
}

function storedState(context: ReturnType<typeof createMockContext>): EasybillInvoiceSyncState | undefined {
  const calls = (context.state.set as MockFn).mock.calls;
  return calls.length > 0 ? (calls[calls.length - 1]![1] as EasybillInvoiceSyncState) : undefined;
}

describe('pullInvoicesFromEasybill', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('imports a finalized invoice as a fully structured receivable document', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(easybillList([invoice()])).mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    expect(context.credentials.getApiKey).toHaveBeenCalledWith('easybill');
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith({
      source: 'easybill',
      externalRef: 'easybill:invoice:1001',
      description: 'Imported from easybill invoice RE-1001',
      invoiceId: 'RE-1001',
      invoiceDate: '2026-11-20',
      dueDate: '2026-12-04',
      currency: 'EUR',
      accountingType: 'RECEIVABLE',
      receiverId: 'company-new-1',
      netAmount: '100.00',
      taxAmount: '19.00',
      totalAmount: '119.00',
      amountDue: '119.00',
      // Text lines and items shown without charge are left out.
      lineItems: [
        {
          name: 'Consulting',
          quantity: 2,
          unitAmount: '50.00',
          taxPercentage: 19,
          netAmount: '100.00',
          taxAmount: '19.00',
          totalAmount: '119.00',
        },
      ],
      taxItems: [{ name: '19% VAT', taxPercentage: 19, netAmount: '100.00', taxAmount: '19.00' }],
      fileName: 'RE-1001.pdf',
      contentType: 'application/pdf',
      contentBase64: PDF_BASE64,
    });
    expect(context.data.importDocument).not.toHaveBeenCalled();
    expect(fetchedUrl(1)).toBe('https://api.easybill.de/rest/v1/documents/1001/pdf');
    expect(context.mappings.upsert).toHaveBeenCalledWith({
      system: 'easybill',
      entity: 'invoice',
      localId: 'imported-doc-1',
      externalId: '1001',
      metadata: expect.objectContaining({ companyId: 'company-new-1', customerId: '501', paidAmountCents: 0 }),
    });
    expect(context.data.patchDocumentIntegrationMeta).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: 'imported-doc-1', system: 'easybill', externalId: '1001', status: 'synced' })
    );
    // An unpaid invoice needs no payment request.
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(context.payments.create).not.toHaveBeenCalled();
  });

  it('queries only finalized invoices edited in the lookback window on the first run', async () => {
    const context = createMockContext({ initialSyncLookbackDays: 30 });
    mockFetch.mockResolvedValueOnce(easybillList([]));

    await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(fetchedUrl(0)).toBe(
      `https://api.easybill.de/rest/v1/documents?type=INVOICE&is_draft=0&edited_at=${daysFromToday(-30)},${daysFromToday(1)}&limit=100&page=1`
    );
  });

  it('creates the customer as a company once and maps it to the easybill customer id', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(easybillList([invoice()])).mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(context.data.listCompanies).toHaveBeenCalledWith({ query: 'billing@acme.test', limit: 10 });
    expect(context.data.createCompany).toHaveBeenCalledWith({
      name: 'Acme GmbH',
      email: 'billing@acme.test',
      phone: undefined,
      url: undefined,
      street: 'Musterstr. 1',
      zip: '10115',
      city: 'Berlin',
      countryIso: 'DE',
      vatId: 'DE123456789',
      taxNumber: undefined,
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'company', externalId: '501', localId: 'company-new-1' })
    );
  });

  it('reuses the mapped company for later invoices of the same customer', async () => {
    const context = createMockContext();
    withMappings(context, { 'company:501': { localId: 'company-77' } });
    mockFetch.mockResolvedValueOnce(easybillList([invoice()])).mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(context.data.createCompany).not.toHaveBeenCalled();
    expect(context.data.listCompanies).not.toHaveBeenCalled();
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({ receiverId: 'company-77' })
    );
  });

  it('builds one tax item per VAT rate when the items add up to the totals', async () => {
    const context = createMockContext();
    const mixed = invoice({
      amount: 11900 + 1070,
      amount_net: 10000 + 1000,
      items: [
        { type: 'POSITION', description: 'Service', quantity: 1, single_price_net: 10000, vat_percent: 19, total_price_net: 10000, total_price_gross: 11900 },
        { type: 'POSITION', description: 'Book', quantity: 1, single_price_net: 1000, vat_percent: 7, total_price_net: 1000, total_price_gross: 1070 },
      ],
    });
    mockFetch.mockResolvedValueOnce(easybillList([mixed])).mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        totalAmount: '129.70',
        netAmount: '110.00',
        taxAmount: '19.70',
        taxItems: [
          { name: '7% VAT', taxPercentage: 7, netAmount: '10.00', taxAmount: '0.70' },
          { name: '19% VAT', taxPercentage: 19, netAmount: '100.00', taxAmount: '19.00' },
        ],
      })
    );
  });

  it('leaves out tax items when a document discount spreads over several rates', async () => {
    const context = createMockContext();
    const discounted = invoice({
      // 10% discount on the whole document.
      amount: 11673,
      amount_net: 9900,
      items: [
        { type: 'POSITION', description: 'Service', quantity: 1, single_price_net: 10000, vat_percent: 19, total_price_net: 10000, total_price_gross: 11900 },
        { type: 'POSITION', description: 'Book', quantity: 1, single_price_net: 1000, vat_percent: 7, total_price_net: 1000, total_price_gross: 1070 },
      ],
    });
    mockFetch.mockResolvedValueOnce(easybillList([discounted])).mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    const input = (context.data.createStructuredDocument as MockFn).mock.calls[0]![0];
    expect(input.taxItems).toBeUndefined();
    expect(input.totalAmount).toBe('116.73');
    expect(input.lineItems).toHaveLength(2);
  });

  it('converts cent amounts, including odd cents and sub-cent item prices', async () => {
    const context = createMockContext();
    const odd = invoice({
      currency: 'chf',
      amount: 12346,
      amount_net: 10375,
      items: [
        { type: 'POSITION', description: 'Hours', quantity: 8.3, single_price_net: 1250.5, vat_percent: 19, total_price_net: 10379.15, total_price_gross: 12351.19 },
      ],
    });
    mockFetch.mockResolvedValueOnce(easybillList([odd])).mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        currency: 'CHF',
        totalAmount: '123.46',
        netAmount: '103.75',
        taxAmount: '19.71',
        lineItems: [
          expect.objectContaining({
            quantity: 8.3,
            unitAmount: '12.505',
            netAmount: '103.7915',
            taxAmount: '19.7204',
            totalAmount: '123.5119',
          }),
        ],
      })
    );
  });

  it('imports the invoice without a file when the PDF download fails', async () => {
    const context = createMockContext();
    mockFetch
      .mockResolvedValueOnce(easybillList([invoice()]))
      .mockResolvedValueOnce(jsonResponse({ code: 404, message: 'Not found' }, 404));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    const input = (context.data.createStructuredDocument as MockFn).mock.calls[0]![0];
    expect(input.contentBase64).toBeUndefined();
    expect(input.fileName).toBeUndefined();
    expect(input.lineItems).toHaveLength(1);
    expect(context.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('PDF download failed'),
      expect.objectContaining({ easybillDocumentId: 1001 })
    );
  });

  it('skips drafts, other document types and cancelled invoices', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(
      easybillList([
        invoice({ id: 1, is_draft: true }),
        invoice({ id: 2, type: 'CREDIT' }),
        invoice({ id: 3, cancel_id: 77 }),
      ])
    );

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(0);
    expect(result.skipped).toBe(3);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    // No PDF and no payment requests.
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not import an invoice again on a later run', async () => {
    const context = createMockContext();
    withMappings(context, { 'invoice:1001': { localId: 'doc-existing', metadata: { paidAmountCents: 0 } } });
    mockFetch.mockResolvedValueOnce(easybillList([invoice()]));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(0);
    expect(result.skipped).toBe(1);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('walks every page of the window', async () => {
    const context = createMockContext();
    mockFetch
      .mockResolvedValueOnce(easybillList([invoice({ id: 1, number: 'RE-1' })], { page: 1, pages: 2 }))
      .mockResolvedValueOnce(fakeResponse(PDF_BASE64))
      .mockResolvedValueOnce(easybillList([invoice({ id: 2, number: 'RE-2' })], { page: 2, pages: 2 }))
      .mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(2);
    expect(fetchedUrl(0)).toContain('&page=1');
    expect(fetchedUrl(2)).toContain('&page=2');
    expect(context.data.createStructuredDocument).toHaveBeenCalledWith(
      expect.objectContaining({ externalRef: 'easybill:invoice:2', invoiceId: 'RE-2' })
    );
  });

  it('moves the checkpoint to the day before the run after a complete window', async () => {
    const context = createMockContext();
    (context.state.get as MockFn).mockResolvedValueOnce({ editedFrom: '2026-10-01' });
    mockFetch.mockResolvedValueOnce(easybillList([invoice()])).mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(fetchedUrl(0)).toContain(`edited_at=2026-10-01,${daysFromToday(1)}&`);
    expect(result.checkpointUpdated).toBe(true);
    expect(context.state.set).toHaveBeenCalledWith('easybill:invoiceSync', { editedFrom: daysFromToday(-1) });
  });

  it('keeps the checkpoint when an invoice fails, so the window is scanned again', async () => {
    const context = createMockContext();
    (context.state.get as MockFn).mockResolvedValueOnce({ editedFrom: '2026-10-01' });
    (context.data.createStructuredDocument as MockFn)
      .mockRejectedValueOnce(new Error('backend unavailable'))
      .mockResolvedValueOnce({ documentId: 'doc-2', duplicate: false });
    mockFetch
      .mockResolvedValueOnce(easybillList([invoice({ id: 1 }), invoice({ id: 2 })]))
      .mockResolvedValueOnce(fakeResponse(PDF_BASE64))
      .mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.failed).toBe(1);
    expect(result.imported).toBe(1);
    expect(result.failures).toEqual([{ externalId: '1', reason: 'backend unavailable' }]);
    expect(result.checkpointUpdated).toBe(false);
    expect(context.state.set).not.toHaveBeenCalled();
  });

  it('stops at the request limit and continues from the same page on the next run', async () => {
    const context = createMockContext();
    (context.state.get as MockFn).mockResolvedValueOnce({ editedFrom: '2026-10-01' });
    mockFetch
      .mockResolvedValueOnce(easybillList([invoice({ id: 1 }), invoice({ id: 2 })], { page: 1, pages: 3 }))
      .mockResolvedValueOnce(fakeResponse(PDF_BASE64))
      .mockResolvedValue(fakeResponse('', 429));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.stoppedEarly).toBe('rate_limited');
    expect(result.imported).toBe(1);
    expect(result.message).toContain('request limit was reached');
    // The rate-limited invoice is left for the next run instead of losing its PDF.
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(1);
    expect(storedState(context)).toEqual({
      editedFrom: '2026-10-01',
      resume: { editedTo: daysFromToday(1), page: 1, openedOn: today(), hadFailures: false },
    });
  });

  it('resumes a partly processed window at the stored page', async () => {
    const context = createMockContext();
    (context.state.get as MockFn).mockResolvedValueOnce({
      editedFrom: '2026-10-01',
      resume: { editedTo: '2026-12-01', page: 3, openedOn: '2026-11-30', hadFailures: false },
    });
    mockFetch.mockResolvedValueOnce(easybillList([invoice()], { page: 3, pages: 3 })).mockResolvedValueOnce(
      fakeResponse(PDF_BASE64)
    );

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(1);
    expect(fetchedUrl(0)).toContain('edited_at=2026-10-01,2026-12-01&limit=100&page=3');
    expect(storedState(context)).toEqual({ editedFrom: '2026-11-29' });
  });

  it('stops when the run time budget is used up and resumes at the same page', async () => {
    const context = createMockContext();
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    (context.data.createStructuredDocument as MockFn).mockImplementation(async () => {
      now = 60_000;
      return { documentId: 'doc-1', duplicate: false };
    });
    mockFetch
      .mockResolvedValueOnce(easybillList([invoice({ id: 1 }), invoice({ id: 2 })], { page: 1, pages: 1 }))
      .mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.stoppedEarly).toBe('time_budget');
    expect(result.imported).toBe(1);
    expect(context.data.createStructuredDocument).toHaveBeenCalledTimes(1);
    expect(storedState(context)?.resume?.page).toBe(1);
  });

  it('records the payments of an invoice that is already paid in easybill', async () => {
    const context = createMockContext();
    mockFetch
      .mockResolvedValueOnce(easybillList([invoice({ paid_amount: 11900, paid_at: '2026-11-25' })]))
      .mockResolvedValueOnce(
        easybillList([payment({ id: 9001, amount: 5000 }), payment({ id: 9002, amount: 6900, payment_at: '2026-11-26', reference: '' })])
      )
      .mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(1);
    expect(result.paymentsRecorded).toBe(2);
    expect(fetchedUrl(1)).toBe('https://api.easybill.de/rest/v1/document-payments?document_id=1001&limit=1000&page=1');
    expect(context.payments.create).toHaveBeenNthCalledWith(1, {
      paymentDate: '2026-11-25',
      amount: '50.00',
      currency: 'EUR',
      direction: 'INCOMING',
      companyId: 'company-new-1',
      reference: 'SEPA-REF-1',
      notes: 'Überweisung',
      externalRef: 'easybill:payment:9001',
      allocations: [{ documentId: 'imported-doc-1', amount: '50.00' }],
    });
    expect(context.payments.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        paymentDate: '2026-11-26',
        amount: '69.00',
        reference: 'easybill payment 9002',
        externalRef: 'easybill:payment:9002',
        allocations: [{ documentId: 'imported-doc-1', amount: '69.00' }],
      })
    );
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: 'payment', externalId: '9001', localId: 'payment-1' })
    );
    expect(context.mappings.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entity: 'invoice',
        externalId: '1001',
        metadata: expect.objectContaining({ paidAmountCents: 11900 }),
      })
    );
  });

  it('records a payment added to an already imported invoice on a later run, once', async () => {
    const context = createMockContext();
    withMappings(context, {
      'invoice:1001': { localId: 'doc-existing', metadata: { paidAmountCents: 5000, companyId: 'company-77' } },
      'payment:9001': { localId: 'payment-existing' },
    });
    mockFetch
      .mockResolvedValueOnce(easybillList([invoice({ paid_amount: 11900 })]))
      .mockResolvedValueOnce(easybillList([payment({ id: 9001, amount: 5000 }), payment({ id: 9002, amount: 6900 })]));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(0);
    expect(result.paymentsRecorded).toBe(1);
    expect(context.data.createStructuredDocument).not.toHaveBeenCalled();
    expect(context.payments.create).toHaveBeenCalledTimes(1);
    expect(context.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        externalRef: 'easybill:payment:9002',
        companyId: 'company-77',
        allocations: [{ documentId: 'doc-existing', amount: '69.00' }],
      })
    );
    expect(context.mappings.upsert).toHaveBeenLastCalledWith({
      system: 'easybill',
      entity: 'invoice',
      localId: 'doc-existing',
      externalId: '1001',
      metadata: { paidAmountCents: 11900, companyId: 'company-77' },
    });
  });

  it('does not load payments again while the paid amount is unchanged', async () => {
    const context = createMockContext();
    withMappings(context, { 'invoice:1001': { localId: 'doc-existing', metadata: { paidAmountCents: 11900 } } });
    mockFetch.mockResolvedValueOnce(easybillList([invoice({ paid_amount: 11900 })]));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.paymentsRecorded).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(context.payments.create).not.toHaveBeenCalled();
  });

  it('fails a run whose API key easybill rejects, without touching the checkpoint', async () => {
    const context = createMockContext();
    mockFetch.mockResolvedValueOnce(jsonResponse({ code: 401, message: 'Wrong Authorization.' }, 401));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe('easybill API request failed with status 401: Wrong Authorization.');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(context.state.set).not.toHaveBeenCalled();
  });

  it('retries a list request easybill answered with 429', async () => {
    const context = createMockContext();
    mockFetch
      .mockResolvedValueOnce(fakeResponse('', 429))
      .mockResolvedValueOnce(easybillList([invoice()]))
      .mockResolvedValueOnce(fakeResponse(PDF_BASE64));

    const result = await pullInvoicesFromEasybill(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.stoppedEarly).toBeUndefined();
    expect(result.imported).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});
