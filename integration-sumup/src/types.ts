export interface SumUpIntegrationConfig {
  merchantCode?: string;
  initialSyncLookbackDays?: number;
  maxTransactionsPerRun?: number;
  matchInvoiceNumbers?: boolean;
  recordUnmatchedTransactions?: boolean;
}

export interface HandlerResult {
  success: boolean;
  message?: string;
  error?: string;
}

export interface TestConnectionResult extends HandlerResult {
  merchantCode?: string;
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

/**
 * The sync reads transactions changed since `changesSince`. A window that
 * needs more than one run keeps its end and the query of its next page.
 */
export interface SumUpTransactionSyncState {
  /** ISO timestamp the current window reads changes from. */
  changesSince: string;
  /** ISO timestamp the next window starts at, while a window is in progress. */
  windowEnd?: string;
  /** History query of the next unprocessed page, while a window is in progress. */
  resumeQuery?: string;
}
