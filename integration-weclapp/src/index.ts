/**
 * weclapp integration handler exports.
 * Manifest is defined in manifest.json at package root.
 */
export { pullInvoicesFromWeclapp, testConnection } from './handlers/index.js';

export type {
  WeclappIntegrationConfig,
  HandlerResult,
  TestConnectionResult,
  InvoiceImportResult,
  SyncFailure,
  WeclappSyncState,
} from './types.js';
