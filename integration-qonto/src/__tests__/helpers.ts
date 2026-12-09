import { vi } from 'vitest';
import type { IntegrationContext, MappingRecord } from '@invoiceleaf/integration-sdk';
import type { QontoIntegrationConfig } from '../types.js';

export const LOGIN = 'acme-gmbh-1234';
export const SECRET_KEY = 'secret-key-123';
export const AUTH_HEADER = `${LOGIN}:${SECRET_KEY}`;
export const API = 'https://thirdparty.qonto.com';

/**
 * Mock context with in-memory state and mappings, so a second run sees the
 * checkpoints and mappings the first run wrote.
 */
export function createMockContext(
  configOverrides: Partial<QontoIntegrationConfig> = {},
  stores: { state?: Map<string, unknown>; mappings?: MappingRecord[] } = {}
): IntegrationContext<QontoIntegrationConfig> {
  const state = stores.state ?? new Map<string, unknown>();
  const mappings = stores.mappings ?? [];
  let importCount = 0;

  return {
    spaceId: 'space-1',
    userId: 'user-1',
    installationId: 'install-1',
    config: { login: LOGIN, ...configOverrides },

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
      importDocument: vi.fn().mockImplementation(async () => {
        importCount += 1;
        return { documentId: `imported-doc-${importCount}`, duplicate: false };
      }),
      createStructuredDocument: vi.fn().mockResolvedValue({ documentId: 'imported-doc-1', duplicate: false }),
      createCompany: vi.fn().mockResolvedValue({ companyId: 'company-new-1', name: 'Created Company' }),
      patchDocumentIntegrationMeta: vi.fn().mockResolvedValue(undefined),
    },

    credentials: {
      getAccessToken: vi.fn().mockResolvedValue('oauth-token'),
      getApiKey: vi.fn().mockResolvedValue(SECRET_KEY),
      refreshToken: vi.fn().mockResolvedValue('refreshed-token'),
      getConnectionInfo: vi.fn().mockResolvedValue({ connected: true, provider: 'qonto' }),
    },

    mappings: {
      get: vi.fn().mockImplementation(async (input: { system: string; entity: string; localId: string }) =>
        mappings.find((m) => m.system === input.system && m.entity === input.entity && m.localId === input.localId) ?? null
      ),
      findByExternal: vi.fn().mockImplementation(
        async (input: { system: string; entity: string; externalId: string }) =>
          mappings.find(
            (m) => m.system === input.system && m.entity === input.entity && m.externalId === input.externalId
          ) ?? null
      ),
      upsert: vi.fn().mockImplementation(async (record: MappingRecord) => {
        mappings.push(record);
      }),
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
      get: vi.fn().mockImplementation(async (key: string) => (state.has(key) ? state.get(key) : null)),
      set: vi.fn().mockImplementation(async (key: string, value: unknown) => {
        state.set(key, value);
      }),
      delete: vi.fn().mockImplementation(async (key: string) => {
        state.delete(key);
      }),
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

export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  responseType?: string;
}

export function fakeResponse(body: string, status = 200, headers: Record<string, string> = {}): object {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers(headers),
    text: vi.fn().mockResolvedValue(body),
    json: vi.fn().mockImplementation(async () => JSON.parse(body)),
  };
}

export function jsonResponse(body: unknown, status = 200): object {
  return fakeResponse(JSON.stringify(body), status, { 'Content-Type': 'application/json' });
}

export function qontoError(status: number, code: string, detail: string): object {
  return jsonResponse({ errors: [{ code, detail }] }, status);
}

/** Answer fetch calls by URL. Unrouted URLs fail the test loudly. */
export function routeFetch(handler: (url: URL, init: FetchInit) => object | undefined): void {
  mockFetch.mockImplementation(async (url: string, init?: FetchInit) => {
    const response = handler(new URL(url), init ?? {});
    if (!response) {
      throw new Error(`Unexpected fetch: ${url}`);
    }
    return response;
  });
}

export function fetchCalls(): Array<{ url: URL; init: FetchInit }> {
  return mockFetch.mock.calls.map(([url, init]) => ({ url: new URL(url as string), init: (init ?? {}) as FetchInit }));
}

export function apiCalls(path: string): Array<{ url: URL; init: FetchInit }> {
  return fetchCalls().filter((call) => call.url.origin === API && call.url.pathname === path);
}

export const ACCOUNT_MAIN = {
  id: 'acc-main',
  slug: 'acme-gmbh-1234-bank-account-1',
  iban: 'DE89370400440532013000',
  name: 'Main account',
  currency: 'EUR',
  status: 'active',
  is_external_account: false,
};

export const ACCOUNT_TAX = {
  id: 'acc-tax',
  slug: 'acme-gmbh-1234-bank-account-2',
  iban: 'DE02120300000000202051',
  name: 'Tax reserve',
  currency: 'EUR',
  status: 'active',
  is_external_account: false,
};

export function organizationResponse(accounts: object[] = [ACCOUNT_MAIN, ACCOUNT_TAX]): object {
  return jsonResponse({
    organization: {
      id: 'org-1',
      name: 'Acme GmbH',
      slug: LOGIN,
      legal_name: 'Acme GmbH',
      bank_accounts: accounts,
    },
  });
}

export function signedUrl(name: string): string {
  return `https://qonto-attachments.s3.eu-central-1.amazonaws.com/${name}?X-Amz-Signature=abc&X-Amz-Expires=1800`;
}

export function attachment(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    created_at: '2026-11-30T18:04:51.000Z',
    file_name: `${id}.pdf`,
    file_size: '48213',
    file_content_type: 'application/pdf',
    url: signedUrl(`${id}.pdf`),
    probative_attachment: { status: 'unavailable' },
    ...overrides,
  };
}

export function transaction(
  id: string,
  updatedAt: string,
  attachments: Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id,
    transaction_id: `acme-gmbh-1234-${id}`,
    amount: 16,
    amount_cents: 1600,
    side: 'debit',
    operation_type: 'card',
    currency: 'EUR',
    label: 'LE PETIT BISTRO PARIS',
    clean_counterparty_name: 'Le Petit Bistro',
    settled_at: '2026-11-30T08:01:12.000Z',
    emitted_at: '2026-11-29T16:22:37.000Z',
    created_at: '2026-11-29T16:22:37.418Z',
    updated_at: updatedAt,
    status: 'completed',
    bank_account_id: 'acc-main',
    attachment_ids: attachments.map((a) => a.id),
    attachments,
    ...overrides,
  };
}

export function listPage(key: string, records: unknown[], nextPage: number | null = null, page = 1): object {
  return jsonResponse({
    [key]: records,
    meta: {
      current_page: page,
      next_page: nextPage,
      prev_page: page > 1 ? page - 1 : null,
      total_pages: nextPage ? nextPage : page,
      total_count: records.length,
      per_page: 25,
    },
  });
}

/** Base64 body the download mock returns for a signed URL. */
export function fileBody(name: string): object {
  return fakeResponse(`BASE64:${name}`);
}
