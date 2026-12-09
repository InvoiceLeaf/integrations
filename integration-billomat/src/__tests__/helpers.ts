import { vi } from 'vitest';
import type { IntegrationContext, MappingRecord } from '@invoiceleaf/integration-sdk';
import type { BillomatIntegrationConfig } from '../types.js';

export function createMockContext(
  configOverrides: Partial<BillomatIntegrationConfig> = {}
): IntegrationContext<BillomatIntegrationConfig> {
  return {
    spaceId: 'space-1',
    userId: 'user-1',
    installationId: 'install-1',
    config: { billomatId: 'mycompany', ...configOverrides },

    data: {
      listDocuments: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 50, hasMore: false }),
      getDocument: vi.fn().mockResolvedValue({ id: 'doc-1' }),
      getDocumentFile: vi.fn().mockResolvedValue({
        documentId: 'doc-1',
        fileName: 'invoice.pdf',
        contentType: 'application/pdf',
        contentBase64: 'dGVzdA==',
      }),
      listCompanies: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 50, hasMore: false }),
      getCompany: vi.fn().mockResolvedValue({ id: 'company-1', name: 'Test Company', lastUpdate: 0, created: 0 }),
      listCategories: vi.fn().mockResolvedValue([]),
      getCategory: vi
        .fn()
        .mockResolvedValue({ id: 'cat-1', spaceId: 'space-1', name: 'Test', createdAt: '', updatedAt: '' }),
      getTag: vi.fn().mockResolvedValue({ id: 'tag-1', spaceId: 'space-1', name: 'Tag', createdAt: '', updatedAt: '' }),
      listTags: vi.fn().mockResolvedValue([]),
      createExport: vi
        .fn()
        .mockResolvedValue({ id: 'export-1', spaceId: 'space-1', format: 'csv', status: 'COMPLETED', createdAt: '' }),
      getExport: vi
        .fn()
        .mockResolvedValue({ id: 'export-1', spaceId: 'space-1', format: 'csv', status: 'COMPLETED', createdAt: '' }),
      importDocument: vi.fn().mockResolvedValue({ documentId: 'imported-doc-1', duplicate: false }),
      createStructuredDocument: vi.fn().mockResolvedValue({ documentId: 'imported-doc-1', duplicate: false }),
      createCompany: vi.fn().mockResolvedValue({ companyId: 'company-new-1', name: 'Created Company' }),
      patchDocumentIntegrationMeta: vi.fn().mockResolvedValue(undefined),
    },

    credentials: {
      getAccessToken: vi.fn().mockResolvedValue('oauth-token'),
      getApiKey: vi.fn().mockResolvedValue('billomat-key'),
      refreshToken: vi.fn().mockResolvedValue('refreshed-token'),
      getConnectionInfo: vi.fn().mockResolvedValue({ connected: true, provider: 'billomat' }),
    },

    mappings: {
      get: vi.fn().mockResolvedValue(null),
      findByExternal: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(false),
    },

    payments: {
      list: vi.fn().mockResolvedValue({ items: [], page: 1, limit: 20, hasMore: false }),
      create: vi.fn().mockResolvedValue({ paymentId: 'payment-1', duplicate: false, status: 'MATCHED' }),
    },

    bank: {
      listAccounts: vi.fn().mockResolvedValue({ items: [] }),
      listTransactions: vi.fn().mockResolvedValue({ items: [], page: 1, limit: 20, hasMore: false }),
    },

    state: {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    },

    email: {
      sendSmtpEmail: vi.fn().mockResolvedValue({ messageId: 'msg-1' }),
      testSmtpImapConnection: vi.fn().mockResolvedValue({ smtp: true, imap: true }),
      crawlImapPdfAttachments: vi.fn().mockResolvedValue({ messages: 0, attachments: 0, items: [] }),
    },

    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
}

export const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

export function fakeResponse(body: string, status = 200, headers: Record<string, string> = {}): object {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers(headers),
    text: vi.fn().mockResolvedValue(body),
    arrayBuffer: vi.fn().mockResolvedValue(new TextEncoder().encode(body).buffer),
  };
}

export function jsonResponse(body: unknown, status = 200): object {
  return fakeResponse(JSON.stringify(body), status, { 'Content-Type': 'application/json' });
}

/**
 * A Billomat list response as the API sends it: one entry arrives as a single
 * object instead of an array, no entries leave out the item key.
 */
export function billomatList(listKey: string, itemKey: string, items: unknown[], total = items.length): object {
  const list: Record<string, unknown> = { '@page': '1', '@per_page': '100', '@total': String(total) };
  if (items.length === 1) {
    list[itemKey] = items[0];
  } else if (items.length > 1) {
    list[itemKey] = items;
  }
  return jsonResponse({ [listKey]: list });
}

/** Base64 of a minimal "%PDF-1.4" file header. */
export const PDF_BASE64 = 'JVBERi0xLjQK';

/** Back the mock mappings and state with in-memory stores, so repeated runs see earlier writes. */
export function useMemoryStores(context: IntegrationContext<BillomatIntegrationConfig>): {
  mappings: Map<string, MappingRecord>;
  state: Map<string, unknown>;
} {
  const mappings = new Map<string, MappingRecord>();
  const state = new Map<string, unknown>();
  (context.mappings.findByExternal as ReturnType<typeof vi.fn>).mockImplementation(
    async (input: { entity: string; externalId: string }) => mappings.get(`${input.entity}:${input.externalId}`) ?? null
  );
  (context.mappings.upsert as ReturnType<typeof vi.fn>).mockImplementation(async (input: MappingRecord) => {
    mappings.set(`${input.entity}:${input.externalId}`, input);
  });
  (context.state.get as ReturnType<typeof vi.fn>).mockImplementation(async (key: string) => state.get(key) ?? null);
  (context.state.set as ReturnType<typeof vi.fn>).mockImplementation(async (key: string, value: unknown) => {
    state.set(key, value);
  });
  return { mappings, state };
}
