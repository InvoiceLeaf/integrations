export interface GoCardlessIntegrationConfig {
  environment?: 'live' | 'sandbox';
  initialSyncLookbackDays?: number;
  maxPaymentsPerRun?: number;
  matchInvoiceNumbers?: boolean;
  recordUnmatchedPayments?: boolean;
}

export interface HandlerResult {
  success: boolean;
  message?: string;
  error?: string;
}

export interface TestConnectionResult extends HandlerResult {
  environment: 'live' | 'sandbox';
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
  failed: number;
  failures: SyncFailure[];
  checkpointUpdated: boolean;
}

export interface GoCardlessPaymentSyncState {
  /** ISO timestamp of the newest `confirmed` payment event that was fully processed. */
  lastEventCreatedAt: string;
}
