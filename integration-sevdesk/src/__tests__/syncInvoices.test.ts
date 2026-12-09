import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Document, IntegrationContext } from '@invoiceleaf/integration-sdk';
import type { SevdeskIntegrationConfig } from '../types.js';
import {
  ENTITY_VOUCHER,
  isSyncableDocument,
  resolveRuntimeDefaults,
  syncInvoices,
  syncSingleDocument,
} from '../handlers/syncInvoices.js';
import { syncInvoiceEvent } from '../handlers/syncInvoiceEvent.js';
import { deleteInvoiceEvent } from '../handlers/deleteInvoiceEvent.js';
import { SevdeskClient } from '../sevdesk/client.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

let calls: Call[] = [];
let bookkeepingVersion = '2.0';
let vouchersInSevdesk: Array<Record<string, unknown>> = [];

function respond(body: unknown, status = 200): object {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: vi.fn().mockResolvedValue(text),
  };
}

/** A small fake of the sevDesk endpoints the plugin uses. */
function routeSevdesk(url: string, init: RequestInit): object {
  const parsed = new URL(url);
  const path = parsed.pathname.replace('/api/v1', '');
  const method = init.method ?? 'GET';
  calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : undefined });

  if (method === 'GET' && path === '/Invoice') return respond({ objects: [] });
  if (method === 'GET' && path === '/Contact') return respond({ objects: [] });
  if (method === 'POST' && path === '/Contact') return respond({ objects: { id: '501', name: 'ACME GmbH' } });
  if (method === 'GET' && path === '/Tools/bookkeepingSystemVersion') {
    return respond({ objects: { version: bookkeepingVersion } });
  }
  if (method === 'GET' && path === '/ReceiptGuidance/forAccountNumber') {
    return respond({
      objects: [
        {
          accountDatevId: 7001,
          accountNumber: parsed.searchParams.get('accountNumber'),
          accountName: 'Bürobedarf',
          allowedTaxRules: [{ id: 9 }, { id: 10 }],
          allowedReceiptTypes: ['EXPENSE'],
        },
      ],
    });
  }
  if (method === 'GET' && path === '/Voucher') {
    const like = parsed.searchParams.get('descriptionLike') ?? '';
    return respond({ objects: vouchersInSevdesk.filter((v) => String(v.description).includes(like)) });
  }
  if (method === 'POST' && path === '/Voucher/Factory/saveVoucher') {
    return respond({ objects: { voucher: { id: '9001', objectName: 'Voucher', status: '50' }, voucherPos: [] } });
  }
  if (method === 'POST' && path === '/Invoice/Factory/saveInvoice') {
    return respond({ objects: { invoice: { id: '7001', invoiceNumber: 'RE-1', status: '100' }, invoicePos: [] } });
  }
  return respond({ error: `unexpected ${method} ${path}` }, 404);
}

function createContext(config: Partial<SevdeskIntegrationConfig> = {}): IntegrationContext<SevdeskIntegrationConfig> {
  return {
    spaceId: 'space-1',
    userId: 'user-1',
    installationId: 'install-1',
    config: { expenseAccountNumber: '4930', ...config },
    data: {
      listDocuments: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 50, hasMore: false }),
      getDocument: vi.fn(),
      patchDocumentIntegrationMeta: vi.fn().mockResolvedValue(undefined),
    },
    credentials: {
      getApiKey: vi.fn().mockResolvedValue('sevdesk-token'),
    },
    mappings: {
      get: vi.fn().mockResolvedValue(null),
      findByExternal: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue(undefined),
    },
    state: {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
    },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as IntegrationContext<SevdeskIntegrationConfig>;
}

/**
 * A processed supplier invoice as the plugin runtime delivers it: the money
 * fields arrive as decimal strings.
 */
function supplierInvoice(overrides: Record<string, unknown> = {}): Document {
  return {
    id: 'doc-payable',
    processed: true,
    accountingType: 'PAYABLE',
    invoiceId: 'R-2026-0042',
    invoiceDate: '2026-11-03T00:00:00Z',
    dueDate: '2026-11-17T00:00:00Z',
    currency: { code: 'EUR' },
    supplier: { id: 'company-acme', name: 'ACME GmbH' },
    receiver: { id: 'company-own', name: 'My Company' },
    netAmount: '150.00',
    taxAmount: '24.50',
    totalAmount: '174.50',
    taxItems: [
      { taxPercentage: 19, netAmount: '100.00', taxAmount: '19.00' },
      { taxPercentage: 7, netAmount: '50.00', taxAmount: '3.50' },
    ],
    description: 'Office chairs',
    ...overrides,
  } as unknown as Document;
}

async function syncOne(context: IntegrationContext<SevdeskIntegrationConfig>, document: Document) {
  const client = new SevdeskClient('sevdesk-token');
  const defaults = await resolveRuntimeDefaults(context, client);
  return syncSingleDocument(context, client, document, defaults, new Map());
}

function call(method: string, path: string): Call | undefined {
  return calls.find((c) => c.method === method && c.path === path);
}

beforeEach(() => {
  calls = [];
  bookkeepingVersion = '2.0';
  vouchersInSevdesk = [];
  mockFetch.mockReset();
  mockFetch.mockImplementation(async (url: string, init: RequestInit) => routeSevdesk(url, init));
});

describe('supplier invoices (PAYABLE)', () => {
  it('become an expense voucher, never a sales invoice', async () => {
    const context = createContext();

    const result = await syncOne(context, supplierInvoice());

    expect(result).toEqual({ entity: 'voucher', id: '9001', number: 'R-2026-0042', status: '50' });
    expect(call('POST', '/Invoice/Factory/saveInvoice')).toBeUndefined();

    const body = call('POST', '/Voucher/Factory/saveVoucher')?.body;
    expect(body?.voucher).toMatchObject({
      objectName: 'Voucher',
      creditDebit: 'C',
      voucherType: 'VOU',
      status: 50,
      voucherDate: '03.11.2026',
      deliveryDate: '03.11.2026',
      paymentDeadline: '17.11.2026',
      supplier: { id: 501, objectName: 'Contact' },
      supplierName: 'ACME GmbH',
      description: 'R-2026-0042',
      currency: 'EUR',
      taxRule: { id: '9', objectName: 'TaxRule' },
    });
    expect(body?.voucher).not.toHaveProperty('propertyForeignCurrencyDeadline');
    expect(body?.voucherPosSave).toEqual([
      expect.objectContaining({
        accountDatev: { id: 7001, objectName: 'AccountDatev' },
        net: true,
        sumNet: 100,
        taxRate: 19,
      }),
      expect.objectContaining({
        accountDatev: { id: 7001, objectName: 'AccountDatev' },
        net: true,
        sumNet: 50,
        taxRate: 7,
      }),
    ]);

    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: ENTITY_VOUCHER, localId: 'doc-payable', externalId: '9001' })
    );
  });

  it('creates the supplier as a sevDesk supplier contact', async () => {
    await syncOne(createContext(), supplierInvoice());

    expect(call('POST', '/Contact')?.body).toMatchObject({
      name: 'ACME GmbH',
      category: { id: 2, objectName: 'Category' },
    });
  });

  it('uses the gross amount when the document has no net amount or tax breakdown', async () => {
    await syncOne(
      createContext(),
      supplierInvoice({ taxItems: [], netAmount: undefined, taxAmount: '19.00', totalAmount: '119.00' })
    );

    expect(call('POST', '/Voucher/Factory/saveVoucher')?.body?.voucherPosSave).toEqual([
      expect.objectContaining({ net: false, sumGross: 119, taxRate: 19 }),
    ]);
  });

  it('asks sevDesk for the exchange rate when the currency is not the account currency', async () => {
    await syncOne(createContext(), supplierInvoice({ currency: { code: 'USD' } }));

    expect(call('POST', '/Voucher/Factory/saveVoucher')?.body?.voucher).toMatchObject({
      currency: 'USD',
      propertyForeignCurrencyDeadline: '03.11.2026',
    });
  });

  it('leaves an existing voucher alone', async () => {
    const context = createContext();
    vi.mocked(context.mappings.get).mockImplementation(async (input) =>
      input.entity === ENTITY_VOUCHER
        ? { ...input, externalId: '8000', metadata: { voucherNumber: 'R-2026-0042', status: 100 } }
        : null
    );

    const result = await syncOne(context, supplierInvoice());

    expect(result).toEqual({ entity: 'voucher', id: '8000', number: 'R-2026-0042', status: 100 });
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('reuses a voucher an earlier run created but could not record', async () => {
    vouchersInSevdesk = [
      { id: '7777', description: 'R-2026-0042-B', status: '50' },
      { id: '8888', description: 'R-2026-0042', status: '50' },
    ];
    const context = createContext();

    const result = await syncOne(context, supplierInvoice());

    expect(result).toMatchObject({ entity: 'voucher', id: '8888' });
    expect(call('POST', '/Voucher/Factory/saveVoucher')).toBeUndefined();
    const lookup = calls.find((c) => c.method === 'GET' && c.path === '/Voucher');
    expect(lookup).toBeDefined();
    expect(context.mappings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ entity: ENTITY_VOUCHER, localId: 'doc-payable', externalId: '8888' })
    );
  });

  it('fails with a clear message and writes nothing while no booking account is set', async () => {
    await expect(
      syncOne(createContext({ expenseAccountNumber: undefined }), supplierInvoice())
    ).rejects.toThrow('Set "Expense Account Number"');

    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('rejects a tax rule the booking account does not allow', async () => {
    await expect(
      syncOne(createContext({ expenseTaxRuleId: '13' }), supplierInvoice())
    ).rejects.toThrow('does not allow expense tax rule 13');
  });

  it('uses the accounting type and tax type on sevDesk bookkeeping 1.0', async () => {
    bookkeepingVersion = '1.0';

    await syncOne(createContext({ expenseAccountingTypeId: 26 }), supplierInvoice());

    const body = call('POST', '/Voucher/Factory/saveVoucher')?.body;
    expect(body?.voucher).toMatchObject({ taxType: 'default' });
    expect(body?.voucher).not.toHaveProperty('taxRule');
    expect(body?.voucherPosSave).toEqual([
      expect.objectContaining({ accountingType: { id: 26, objectName: 'AccountingType' } }),
      expect.objectContaining({ accountingType: { id: 26, objectName: 'AccountingType' } }),
    ]);
    expect(call('GET', '/ReceiptGuidance/forAccountNumber')).toBeUndefined();
  });

  it('waits until the document is processed', () => {
    expect(isSyncableDocument(supplierInvoice({ processed: false }), false, false)).toBe(false);
    expect(isSyncableDocument(supplierInvoice(), false, false)).toBe(true);
  });
});

describe('sales invoices', () => {
  it('read the amounts the runtime delivers as strings', async () => {
    const salesInvoice = {
      id: 'doc-receivable',
      processed: true,
      accountingType: 'RECEIVABLE',
      invoiceId: 'INV-7',
      invoiceDate: '2026-11-03T00:00:00Z',
      receiver: { id: 'company-client', name: 'Client AG' },
      netAmount: '200.00',
      taxAmount: '38.00',
      totalAmount: '238.00',
      lineItems: [{ name: 'Consulting', quantity: 2, unitAmount: '100.00', netAmount: '200.00', taxAmount: '38.00' }],
    } as unknown as Document;

    const result = await syncOne(createContext(), salesInvoice);

    expect(result).toMatchObject({ entity: 'invoice', id: '7001' });
    expect(call('POST', '/Voucher/Factory/saveVoucher')).toBeUndefined();
    const body = call('POST', '/Invoice/Factory/saveInvoice')?.body;
    expect(body?.invoice).toMatchObject({ taxRate: 19 });
    expect(body?.invoicePos).toEqual([expect.objectContaining({ name: 'Consulting', quantity: 2, price: 100, taxRate: 19 })]);
  });
});

describe('syncInvoices (scheduled)', () => {
  it('keeps syncing sales invoices when supplier invoices lack a booking account', async () => {
    const context = createContext({ expenseAccountNumber: undefined });
    vi.mocked(context.data.listDocuments).mockResolvedValue({
      items: [
        supplierInvoice({ id: 'p1' }),
        supplierInvoice({ id: 'p2' }),
        {
          id: 'r1',
          processed: true,
          accountingType: 'RECEIVABLE',
          invoiceDate: '2026-11-03T00:00:00Z',
          netAmount: '10.00',
        } as unknown as Document,
      ],
      total: 3,
      page: 1,
      limit: 50,
      hasMore: false,
    });

    const result = await syncInvoices({} as never, context);

    expect(result).toMatchObject({ synced: 1, failed: 2 });
    expect(result.failures.map((f) => f.documentId)).toEqual(['p1', 'p2']);
    expect(calls.filter((c) => c.path === '/Tools/bookkeepingSystemVersion')).toHaveLength(1);
    expect(context.data.patchDocumentIntegrationMeta).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: 'r1', status: 'synced', metadata: expect.objectContaining({ sevdeskInvoiceId: '7001' }) })
    );
  });
});

describe('syncInvoiceEvent', () => {
  it('records the voucher on the document', async () => {
    const context = createContext();
    vi.mocked(context.data.getDocument).mockResolvedValue(supplierInvoice());

    const result = await syncInvoiceEvent({ documentId: 'doc-payable' } as never, context);

    expect(result.success).toBe(true);
    expect(context.data.patchDocumentIntegrationMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: 'doc-payable',
        externalId: '9001',
        status: 'synced',
        metadata: { sevdeskVoucherId: '9001', voucherNumber: 'R-2026-0042', sevdeskStatus: '50' },
      })
    );
  });

  it('skips uploads that were not processed into an invoice without fetching them', async () => {
    const context = createContext();

    const result = await syncInvoiceEvent(
      { documentId: 'doc-rejected', document: { id: 'doc-rejected', errorType: 1 } } as never,
      context
    );

    expect(result).toMatchObject({ success: true });
    expect(context.data.getDocument).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

describe('deleteInvoiceEvent', () => {
  it('leaves a supplier invoice voucher in sevDesk', async () => {
    const context = createContext();
    vi.mocked(context.mappings.get).mockImplementation(async (input) =>
      input.entity === ENTITY_VOUCHER ? { ...input, externalId: '9001' } : null
    );

    const result = await deleteInvoiceEvent({ documentId: 'doc-payable' }, context);

    expect(result.success).toBe(true);
    expect(result.message).toContain('voucher 9001');
    expect(calls).toEqual([]);
  });
});
