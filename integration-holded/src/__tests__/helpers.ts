import { vi } from 'vitest';
import type { IntegrationContext } from '@invoiceleaf/integration-sdk';
import type { HoldedIntegrationConfig } from '../types.js';

export function createMockContext(
  configOverrides: Partial<HoldedIntegrationConfig> = {}
): IntegrationContext<HoldedIntegrationConfig> {
  return {
    spaceId: 'space-1',
    userId: 'user-1',
    installationId: 'install-1',
    config: configOverrides,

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
      getApiKey: vi.fn().mockResolvedValue('holded_key_123'),
      refreshToken: vi.fn().mockResolvedValue('refreshed-token'),
      getConnectionInfo: vi.fn().mockResolvedValue({ connected: true, provider: 'holded' }),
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


/** A Holded list page (`items`, `has_more`, `cursor`). */
export function holdedPage<T>(items: T[], cursor: string | null = null): object {
  return jsonResponse({ items, has_more: cursor !== null, cursor });
}

/** A Holded problem document error response. */
export function problemResponse(status: number, title: string, detail?: string): object {
  return fakeResponse(JSON.stringify({ type: 'https://api.holded.com/problems/x', title, status, detail }), status, {
    'Content-Type': 'application/problem+json',
  });
}

type Route = { match: (url: string) => boolean; responses: object[] };

/**
 * Routes mocked fetch calls by URL. Each route answers with its responses in
 * order and repeats the last one; unmatched URLs fail the test.
 */
export function routeFetch(routes: Record<string, object | object[]>): void {
  const table: Route[] = Object.entries(routes).map(([fragment, value]) => ({
    match: (url: string) => url.includes(fragment),
    responses: Array.isArray(value) ? [...value] : [value],
  }));
  mockFetch.mockImplementation(async (url: string) => {
    const route = table.find((entry) => entry.match(url));
    if (!route) {
      throw new Error(`Unexpected fetch: ${url}`);
    }
    return route.responses.length > 1 ? route.responses.shift() : route.responses[0];
  });
}

/** The query parameters of the nth fetch call (0-based). */
export function fetchParams(callIndex: number): URLSearchParams {
  const url = String(mockFetch.mock.calls[callIndex]![0]);
  return new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
}

/** Every fetched URL, in call order. */
export function fetchedUrls(): string[] {
  return mockFetch.mock.calls.map((call) => String(call[0]));
}
