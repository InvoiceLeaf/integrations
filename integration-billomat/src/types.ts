export interface BillomatIntegrationConfig {
  /** Billomat ID: the subdomain of the account, e.g. `mycompany` for mycompany.billomat.net. */
  billomatId?: string;
  initialSyncLookbackDays?: number;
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
  processed: number;
  imported: number;
  skipped: number;
  failed: number;
  paymentsRecorded: number;
  failures: SyncFailure[];
  checkpointUpdated: boolean;
}

export interface BillomatSyncState {
  /**
   * Start time (ISO) of the last run that processed everything it listed.
   * Records Billomat last changed before this time were handled by that run.
   */
  lastCompleteRunAt: string;
}
