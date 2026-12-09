import { vi } from 'vitest';
import type { IntegrationContext, MappingRecord } from '@invoiceleaf/integration-sdk';
import type { PapierkramIntegrationConfig } from '../types.js';

export function createMockContext(
  configOverrides: Partial<PapierkramIntegrationConfig> = {}
): IntegrationContext<PapierkramIntegrationConfig> {
  return {
    spaceId: 'space-1',
    userId: 'user-1',
    installationId: 'install-1',
    config: { subdomain: 'meinefirma', ...configOverrides },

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
      getCategory: vi.fn().mockResolvedValue({ id: 'cat-1', spaceId: 'space-1', name: 'Test', createdAt: '', updatedAt: '' }),
      getTag: vi.fn().mockResolvedValue({ id: 'tag-1', spaceId: 'space-1', name: 'Tag', createdAt: '', updatedAt: '' }),
      listTags: vi.fn().mockResolvedValue([]),
      createExport: vi.fn().mockResolvedValue({ id: 'export-1', spaceId: 'space-1', format: 'csv', status: 'COMPLETED', createdAt: '' }),
      getExport: vi.fn().mockResolvedValue({ id: 'export-1', spaceId: 'space-1', format: 'csv', status: 'COMPLETED', createdAt: '' }),
      importDocument: vi.fn().mockResolvedValue({ documentId: 'imported-doc-1', duplicate: false }),
      createStructuredDocument: vi.fn().mockResolvedValue({ documentId: 'imported-doc-1', duplicate: false }),
      createCompany: vi.fn().mockResolvedValue({ companyId: 'company-new-1', name: 'Created Company' }),
      patchDocumentIntegrationMeta: vi.fn().mockResolvedValue(undefined),
    },

    credentials: {
      getAccessToken: vi.fn().mockResolvedValue('oauth-token'),
      getApiKey: vi.fn().mockResolvedValue('pk-token-123'),
      refreshToken: vi.fn().mockResolvedValue('refreshed-token'),
      getConnectionInfo: vi.fn().mockResolvedValue({ connected: true, provider: 'papierkram' }),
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

/** Response shaped like the plugin runtime's fetch polyfill result. */
export function fakeResponse(body: string, status = 200, headers: Record<string, string> = {}): object {
  const lowerCased: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    lowerCased[key.toLowerCase()] = value;
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { get: (name: string) => lowerCased[name.toLowerCase()] ?? null },
    text: vi.fn().mockResolvedValue(body),
  };
}

export function jsonResponse(body: unknown, status = 200): object {
  return fakeResponse(JSON.stringify(body), status, { 'Content-Type': 'application/json' });
}

export function invoiceList<T>(entries: T[], hasMore = false, page = 1): object {
  return jsonResponse({
    type: 'list',
    page,
    page_size: 100,
    total_pages: hasMore ? page + 1 : page,
    total_entries: entries.length,
    has_more: hasMore,
    entries,
  });
}

/** The URL of the n-th fetch call. */
export function fetchUrl(index: number): string {
  return String(mockFetch.mock.calls[index]![0]);
}

/**
 * Back `context.mappings` with an in-memory store, so repeated runs see the
 * mappings earlier runs wrote.
 */
export function useMappingStore(context: IntegrationContext<PapierkramIntegrationConfig>): Map<string, MappingRecord> {
  const store = new Map<string, MappingRecord>();
  const key = (system: string, entity: string, externalId: string) => `${system}|${entity}|${externalId}`;
  (context.mappings.findByExternal as ReturnType<typeof vi.fn>).mockImplementation(
    async (input: { system: string; entity: string; externalId: string }) =>
      store.get(key(input.system, input.entity, input.externalId)) ?? null
  );
  (context.mappings.upsert as ReturnType<typeof vi.fn>).mockImplementation(async (record: MappingRecord) => {
    store.set(key(record.system, record.entity, record.externalId), record);
  });
  return store;
}
