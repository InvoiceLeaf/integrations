/**
 * Billomat integration handler exports.
 * Manifest is defined in manifest.json at package root.
 */
export { pullInvoicesFromBillomat, testConnection } from './handlers/index.js';

export type {
  BillomatIntegrationConfig,
  HandlerResult,
  TestConnectionResult,
  InvoiceImportResult,
  SyncFailure,
  BillomatSyncState,
} from './types.js';
