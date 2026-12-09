import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MappingRecord, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { pullQontoReceipts } from '../handlers/pullQontoReceipts.js';
import { pullQontoSupplierInvoices } from '../handlers/pullQontoSupplierInvoices.js';
import {
  API,
  AUTH_HEADER,
  apiCalls,
  attachment,
  createMockContext,
  fetchCalls,
  fileBody,
  jsonResponse,
  listPage,
  mockFetch,
  organizationResponse,
  qontoError,
  routeFetch,
  transaction,
} from './helpers.js';

const SCHEDULE_INPUT = { scheduledTime: '2026-12-09T10:45:00Z' } as unknown as ScheduleInput;
const S3_HOST = 'qonto-attachments.s3.eu-central-1.amazonaws.com';
const STATE_KEY = 'qonto:supplierInvoicesUpdatedAt';

function supplierInvoice(id: string, updatedAt: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    organization_id: 'org-1',
    supplier_id: 'sup-1',
    file_name: `${id}.pdf`,
    invoice_number: 'INV-2026-118',
    supplier_name: 'Druckerei Huber GmbH',
    total_amount: { value: '119.00', currency: 'EUR' },
    issue_date: '2026-11-28',
    due_date: '2026-12-12',
    status: 'to_review',
    source: 'email_forward',
    created_at: updatedAt,
    updated_at: updatedAt,
    attachment_id: `att-${id}`,
    is_attachment_invoice: true,
    attachment_category: 'INVOICE',
    is_attachment_non_financial: false,
    ...overrides,
  };
}

/** Route supplier invoice listings, attachment lookups and signed-URL downloads. */
function routeQonto(
  listing: (url: URL) => object,
  attachments: Record<string, Record<string, unknown>> = {}
): void {
  routeFetch((url) => {
    if (url.hostname === S3_HOST) {
      return fileBody(url.pathname.slice(1));
    }
    if (url.origin !== API) {
      return undefined;
    }
    if (url.pathname === '/v2/supplier_invoices') {
      return listing(url);
    }
    const match = /^\/v2\/attachments\/(.+)$/.exec(url.pathname);
    if (match) {
      return jsonResponse({ attachment: attachments[match[1]!] ?? attachment(match[1]!) });
    }
    return undefined;
  });
}

describe('pullQontoSupplierInvoices', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('imports the file of a supplier invoice through its attachment', async () => {
    const context = createMockContext();
    routeQonto(() => listPage('supplier_invoices', [supplierInvoice('si-1', '2026-12-01T10:00:00+01:00')]));

    const result = await pullQontoSupplierInvoices(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    const [listing] = apiCalls('/v2/supplier_invoices');
    expect(listing!.init.headers?.Authorization).toBe(AUTH_HEADER);
    expect(listing!.url.searchParams.get('filter[updated_at_to]')).toBe(result.startedAt);
    expect(listing!.url.searchParams.get('sort_by')).toBe('updated_at:asc');
    expect(listing!.url.searchParams.get('per_page')).toBe('25');
    expect(listing!.url.searchParams.get('page')).toBe('1');
    expect(apiCalls('/v2/attachments/att-si-1')[0]!.init.headers?.Authorization).toBe(AUTH_HEADER);

    const download = fetchCalls().find((call) => call.url.hostname === S3_HOST);
    expect(download!.init).toEqual({ method: 'GET', responseType: 'base64' });

    expect(context.data.importDocument).toHaveBeenCalledWith({
      fileName: 'att-si-1.pdf',
      contentType: 'application/pdf',
      contentBase64: 'BASE64:att-si-1.pdf',
      source: 'qonto',
      description: 'Qonto supplier invoice: Druckerei Huber GmbH, no. INV-2026-118, 119.00 EUR, 2026-11-28',
      externalRef: 'qonto:supplier-invoice:si-1',
    });
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        system: 'qonto',
        entity: 'attachment',
        externalId: 'att-si-1',
        metadata: expect.objectContaining({ qontoSource: 'supplier_invoice', supplierInvoiceId: 'si-1' }),
      })
    );
    expect(context.state.set).toHaveBeenCalledWith(STATE_KEY, { updatedAtFrom: '2026-12-01T10:00:00+01:00' });
  });

  it('does not import a file again that was already imported as a transaction receipt', async () => {
    const state = new Map<string, unknown>();
    const mappings: MappingRecord[] = [];

    const receipts = createMockContext({ bankAccount: 'acc-main' }, { state, mappings });
    routeFetch((url) => {
      if (url.hostname === S3_HOST) {
        return fileBody(url.pathname.slice(1));
      }
      if (url.pathname === '/v2/organization') {
        return organizationResponse();
      }
      if (url.pathname === '/v2/transactions') {
        return listPage('transactions', [
          transaction('tx-1', '2026-12-01T10:00:00.000Z', [attachment('att-shared')]),
        ]);
      }
      return undefined;
    });
    await pullQontoReceipts(SCHEDULE_INPUT, receipts);
    expect(receipts.data.importDocument).toHaveBeenCalledTimes(1);

    mockFetch.mockReset();
    const invoices = createMockContext({}, { state, mappings });
    routeQonto(() =>
      listPage('supplier_invoices', [
        supplierInvoice('si-7', '2026-12-01T10:05:00.000Z', { attachment_id: 'att-shared' }),
      ])
    );
    const result = await pullQontoSupplierInvoices(SCHEDULE_INPUT, invoices);

    expect(result.success).toBe(true);
    expect(result.duplicates).toBe(1);
    expect(result.imported).toBe(0);
    expect(invoices.data.importDocument).not.toHaveBeenCalled();
    expect(apiCalls('/v2/attachments/att-shared')).toHaveLength(0);
    expect(fetchCalls().some((call) => call.url.hostname === S3_HOST)).toBe(false);
  });

  it('skips invoices without a file, discarded ones and non-financial documents', async () => {
    const context = createMockContext();
    routeQonto(() =>
      listPage('supplier_invoices', [
        supplierInvoice('si-1', '2026-12-01T10:00:00.000Z', { attachment_id: null }),
        supplierInvoice('si-2', '2026-12-01T10:01:00.000Z', { status: 'discarded' }),
        supplierInvoice('si-3', '2026-12-01T10:02:00.000Z', {
          is_attachment_non_financial: true,
          attachment_category: 'OTHER_NON_FINANCIAL_DOCUMENT',
        }),
      ])
    );

    const result = await pullQontoSupplierInvoices(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.processed).toBe(3);
    expect(result.skipped).toBe(3);
    expect(context.data.importDocument).not.toHaveBeenCalled();
    expect(fetchCalls().filter((call) => call.url.pathname.startsWith('/v2/attachments'))).toHaveLength(0);
    expect(context.state.set).toHaveBeenCalledWith(STATE_KEY, { updatedAtFrom: '2026-12-01T10:02:00.000Z' });
  });

  it('skips files that are not PDF, JPEG or PNG, such as XML e-invoices', async () => {
    const context = createMockContext();
    routeQonto(() => listPage('supplier_invoices', [supplierInvoice('si-1', '2026-12-01T10:00:00.000Z')]), {
      'att-si-1': attachment('att-si-1', { file_name: 'xrechnung.xml', file_content_type: 'application/xml' }),
    });

    const result = await pullQontoSupplierInvoices(SCHEDULE_INPUT, context);

    expect(result.success).toBe(true);
    expect(result.unsupported).toBe(1);
    expect(context.data.importDocument).not.toHaveBeenCalled();
    expect(fetchCalls().some((call) => call.url.hostname === S3_HOST)).toBe(false);
  });

  it('continues from the newest updated_at of each completed page', async () => {
    const context = createMockContext();
    const si1 = supplierInvoice('si-1', '2026-12-01T10:00:00+01:00');
    const si2 = supplierInvoice('si-2', '2026-12-01T11:00:00+01:00');
    const si3 = supplierInvoice('si-3', '2026-12-01T12:00:00+01:00');
    routeQonto((url) =>
      url.searchParams.get('filter[updated_at_from]') === '2026-12-01T11:00:00+01:00'
        ? listPage('supplier_invoices', [si2, si3])
        : listPage('supplier_invoices', [si1, si2], 2)
    );

    const result = await pullQontoSupplierInvoices(SCHEDULE_INPUT, context);

    expect(result.imported).toBe(3);
    expect(result.processed).toBe(3);
    const listings = apiCalls('/v2/supplier_invoices');
    expect(listings).toHaveLength(2);
    expect(listings[1]!.url.searchParams.get('page')).toBe('1');
    expect((context.state.set as ReturnType<typeof vi.fn>).mock.calls).toEqual([
      [STATE_KEY, { updatedAtFrom: '2026-12-01T11:00:00+01:00' }],
      [STATE_KEY, { updatedAtFrom: '2026-12-01T12:00:00+01:00' }],
    ]);
  });

  it('keeps the checkpoint when a download fails', async () => {
    const state = new Map<string, unknown>([[STATE_KEY, { updatedAtFrom: '2026-11-30T00:00:00.000Z' }]]);
    const resumed = createMockContext({}, { state });
    routeFetch((url) => {
      if (url.hostname === S3_HOST) {
        return jsonResponse({}, 403);
      }
      if (url.pathname === '/v2/supplier_invoices') {
        return listPage('supplier_invoices', [supplierInvoice('si-1', '2026-12-01T10:00:00.000Z')]);
      }
      if (url.pathname === '/v2/attachments/att-si-1') {
        return jsonResponse({ attachment: attachment('att-si-1') });
      }
      return undefined;
    });

    const result = await pullQontoSupplierInvoices(SCHEDULE_INPUT, resumed);

    expect(result.success).toBe(false);
    expect(result.failures).toEqual([
      { externalId: 'supplier-invoice:si-1', reason: 'Qonto attachment download failed with status 403' },
    ]);
    expect(apiCalls('/v2/supplier_invoices')[0]!.url.searchParams.get('filter[updated_at_from]')).toBe(
      '2026-11-30T00:00:00.000Z'
    );
    expect(resumed.state.set).not.toHaveBeenCalled();
    expect(resumed.data.importDocument).not.toHaveBeenCalled();
  });

  it('reports a listing Qonto refuses', async () => {
    const context = createMockContext();
    routeQonto(() => qontoError(403, 'forbidden', 'User does not have sufficient permissions for this action.'));

    const result = await pullQontoSupplierInvoices(SCHEDULE_INPUT, context);

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      'Qonto denied access to /v2/supplier_invoices (403): User does not have sufficient permissions for this action.'
    );
  });
});
