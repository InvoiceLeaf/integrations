export interface WeclappIntegrationConfig {
  tenant?: string;
  initialSyncLookbackDays?: number;
  maxInvoicesPerRun?: number;
  attachProviderPdf?: boolean;
}

export interface HandlerResult {
  success: boolean;
  message?: string;
  error?: string;
}

export interface TestConnectionResult extends HandlerResult {
  invoicesReadable: boolean;
  openItemsReadable: boolean;
}

export interface SyncFailure {
  externalId: string;
  reason: string;
}

export interface InvoiceImportResult extends HandlerResult {
  startedAt: string;
  completedAt: string;
  /** Sales invoices read in this run. */
  processed: number;
  imported: number;
  skipped: number;
  /** Open items (the invoices' receivables) read in this run. */
  openItemsProcessed: number;
  paymentsRecorded: number;
  failed: number;
  failures: SyncFailure[];
  checkpointUpdated: boolean;
}

export interface WeclappSyncState {
  /** Epoch milliseconds of the newest `lastModifiedDate` that was fully processed. */
  lastModifiedDate: number;
}
