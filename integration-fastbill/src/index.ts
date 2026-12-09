/**
 * FastBill integration handler exports.
 * Manifest is defined in manifest.json at package root.
 */
export { pullInvoicesFromFastbill, testConnection } from './handlers/index.js';

export type {
  FastBillIntegrationConfig,
  HandlerResult,
  TestConnectionResult,
  InvoiceImportResult,
  SyncFailure,
  FastBillSyncState,
} from './types.js';
