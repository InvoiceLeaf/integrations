export interface QontoIntegrationConfig {
  /** Login shown next to the secret key on the Qonto API key page. */
  login?: string;
  initialSyncLookbackDays?: number;
  /** Optional IBAN or Qonto bank account ID; receipts come from this account only. */
  bankAccount?: string;
}

export interface HandlerResult {
  success: boolean;
  message?: string;
  error?: string;
}

export interface TestConnectionResult extends HandlerResult {
  organizationName?: string;
  bankAccounts: number;
}

export interface ImportFailure {
  externalId: string;
  reason: string;
}

export interface ImportRunResult extends HandlerResult {
  startedAt: string;
  completedAt: string;
  /** Transactions (receipts trigger) or supplier invoices (supplier invoice trigger) read. */
  processed: number;
  imported: number;
  /** Files InvoiceLeaf already had (mapping or externalRef dedupe). */
  duplicates: number;
  /** Files that are not PDF, JPEG or PNG. */
  unsupported: number;
  /** Supplier invoices without a file, discarded or flagged as non-financial. */
  skipped: number;
  failed: number;
  failures: ImportFailure[];
  checkpointUpdated: boolean;
  /** True when the run stopped at the per-run file limit; the next run continues. */
  limitReached: boolean;
}

export interface QontoSyncState {
  /** `updated_at` of the newest record whose files were fully processed. */
  updatedAtFrom: string;
}
