export interface HoldedIntegrationConfig {
  initialSyncLookbackDays?: number;
  syncIntervalHours?: number;
  attachInvoicePdf?: boolean;
}

export interface HandlerResult {
  success: boolean;
  message?: string;
  error?: string;
}

export type TestConnectionResult = HandlerResult;

export interface SyncFailure {
  externalId: string;
  reason: string;
}

export interface InvoiceImportResult extends HandlerResult {
  startedAt: string;
  completedAt: string;
  /** True when the run did nothing because the sync interval has not passed. */
  notDue: boolean;
  processed: number;
  imported: number;
  skipped: number;
  failed: number;
  paymentsRecorded: number;
  failures: SyncFailure[];
  /** Invoices left for the next run because this run's request budget was spent. */
  deferred: number;
  /** Issue date the next run lists invoices from. */
  nextFromDate?: string;
}

export interface HoldedInvoiceSyncState {
  /**
   * Issue date (YYYY-MM-DD) the next run lists invoices from: every invoice
   * dated before it is imported and either paid in full, cancelled, or more
   * than a year old.
   */
  fromDate?: string;
  /** Epoch milliseconds of the last run that called the Holded API. */
  lastRunAt?: number;
}
