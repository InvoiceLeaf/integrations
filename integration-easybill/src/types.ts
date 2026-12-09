export interface EasybillIntegrationConfig {
  initialSyncLookbackDays?: number;
}

export interface HandlerResult {
  success: boolean;
  message?: string;
  error?: string;
}

export interface TestConnectionResult extends HandlerResult {
  /** Finalized invoices the API key can read. */
  invoiceCount?: number;
}

export interface SyncFailure {
  externalId: string;
  reason: string;
}

/** Why a run ended before its window was fully processed. */
export type StopReason = 'rate_limited' | 'time_budget';

export interface InvoiceImportResult extends HandlerResult {
  startedAt: string;
  completedAt: string;
  processed: number;
  imported: number;
  skipped: number;
  paymentsRecorded: number;
  failed: number;
  failures: SyncFailure[];
  checkpointUpdated: boolean;
  /** Set when the run stopped early; the next run continues where it stopped. */
  stoppedEarly?: StopReason;
}

export interface EasybillInvoiceSyncState {
  /** First `edited_at` day (YYYY-MM-DD, inclusive) of the next window to scan. */
  editedFrom: string;
  /** Present while a window is only partly processed. */
  resume?: {
    /** Last `edited_at` day (inclusive) of the window being processed. */
    editedTo: string;
    /** Page of the window to continue with. */
    page: number;
    /** UTC day the window was opened; the next window starts the day before. */
    openedOn: string;
    /** An invoice of this window failed, so the window is scanned again. */
    hadFailures: boolean;
  };
}
