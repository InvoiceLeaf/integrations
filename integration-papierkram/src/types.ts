export interface PapierkramIntegrationConfig {
  subdomain?: string;
  lookbackDays?: number;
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
}

export interface SyncFailure {
  externalId: string;
  reason: string;
}

export interface InvoiceImportResult extends HandlerResult {
  startedAt: string;
  completedAt: string;
  /** Invoices listed in the lookback window. */
  processed: number;
  imported: number;
  /** New invoices left for the next run because of the per-run limit. */
  deferred: number;
  skipped: number;
  failed: number;
  paymentsRecorded: number;
  failures: SyncFailure[];
}
