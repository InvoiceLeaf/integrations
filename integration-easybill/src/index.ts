/**
 * easybill integration handler exports.
 * Manifest is defined in manifest.json at package root.
 */
export { pullInvoicesFromEasybill, testConnection } from './handlers/index.js';

export type {
  EasybillIntegrationConfig,
  HandlerResult,
  TestConnectionResult,
  InvoiceImportResult,
  SyncFailure,
  StopReason,
  EasybillInvoiceSyncState,
} from './types.js';
