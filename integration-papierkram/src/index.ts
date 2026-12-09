/**
 * Papierkram integration handler exports.
 * Manifest is defined in manifest.json at package root.
 */
export { pullInvoicesFromPapierkram, testConnection } from './handlers/index.js';

export type {
  PapierkramIntegrationConfig,
  HandlerResult,
  TestConnectionResult,
  InvoiceImportResult,
  SyncFailure,
} from './types.js';
