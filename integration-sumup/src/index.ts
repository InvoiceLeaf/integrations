/**
 * SumUp integration handler exports.
 * Manifest is defined in manifest.json at package root.
 */
export {
  syncSumUpPayments,
  testConnection,
} from './handlers/index.js';

export type {
  SumUpIntegrationConfig,
  HandlerResult,
  TestConnectionResult,
  PaymentSyncResult,
  SyncFailure,
  SumUpTransactionSyncState,
} from './types.js';
