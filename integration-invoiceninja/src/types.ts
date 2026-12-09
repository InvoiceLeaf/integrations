export interface InvoiceNinjaIntegrationConfig {
  baseUrl?: string;
  initialSyncLookbackDays?: number;
  maxInvoicesPerRun?: number;
  attachInvoicePdf?: boolean;
}

export interface HandlerResult {
  success: boolean;
  message?: string;
  error?: string;
}

export interface TestConnectionResult extends HandlerResult {
  baseUrl?: string;
  companyName?: string;
}

export interface SyncFailure {
  externalId: string;
  reason: string;
}

export interface InvoiceImportResult extends HandlerResult {
  startedAt: string;
  completedAt: string;
  processed: number;
  imported: number;
  skipped: number;
  failed: number;
  paymentsRecorded: number;
  failures: SyncFailure[];
  checkpointUpdated: boolean;
}

export interface InvoiceNinjaInvoiceSyncState {
  /**
   * Unix seconds: every invoice changed before this moment has been processed.
   * The next run lists invoices with `updated_at` at or after it.
   */
  lastUpdatedAt: number;
}
