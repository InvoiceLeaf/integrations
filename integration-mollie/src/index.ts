/**
 * Mollie integration handler exports.
 * Manifest is defined in manifest.json at package root.
 */
export {
  syncMolliePayments,
  testConnection,
} from './handlers/index.js';

export type {
  MollieIntegrationConfig,
  MollieMode,
  HandlerResult,
  TestConnectionResult,
  PaymentSyncResult,
  SyncFailure,
  MolliePaymentSyncState,
} from './types.js';
