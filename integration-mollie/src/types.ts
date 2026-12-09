export interface MollieIntegrationConfig {
  initialSyncLookbackDays?: number;
  maxPaymentsPerRun?: number;
  matchByInvoiceNumber?: boolean;
  recordUnmatchedPayments?: boolean;
}

export type MollieMode = 'live' | 'test';

export interface HandlerResult {
  success: boolean;
  message?: string;
  error?: string;
}

export interface TestConnectionResult extends HandlerResult {
  paymentsReadable: boolean;
  mode?: MollieMode;
}

export interface SyncFailure {
  externalId: string;
  reason: string;
}

export interface PaymentSyncResult extends HandlerResult {
  startedAt: string;
  completedAt: string;
  processed: number;
  recorded: number;
  allocated: number;
  unmatched: number;
  skipped: number;
  /** Payments still open, pending or authorized; re-checked on the next run. */
  pending: number;
  failed: number;
  failures: SyncFailure[];
  checkpointUpdated: boolean;
}

export interface MolliePaymentSyncState {
  /** Mode of the API key the state was written with; a different key mode starts over. */
  mode: MollieMode;
  /** ID of the newest payment that was fully processed. The next run lists from here. */
  lastPaymentId: string;
  /** Payments seen as open, pending or authorized that may still become paid. */
  pendingPaymentIds: string[];
}
