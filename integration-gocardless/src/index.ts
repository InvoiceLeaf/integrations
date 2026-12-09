/**
 * GoCardless integration handler exports.
 * Manifest is defined in manifest.json at package root.
 */
export {
  syncGoCardlessPayments,
  testConnection,
} from './handlers/index.js';

export type {
  GoCardlessIntegrationConfig,
  HandlerResult,
  TestConnectionResult,
  PaymentSyncResult,
  SyncFailure,
  GoCardlessPaymentSyncState,
} from './types.js';
