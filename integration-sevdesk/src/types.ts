export interface SevdeskIntegrationConfig {
  baseUrl?: string;
  contactCategoryId?: number;
  contactPersonId?: number;
  addressCountryId?: number;
  unityId?: number;
  targetStatus?: 100 | 200;
  sendTypeForOpenStatus?: 'VPR' | 'VP' | 'VM' | 'VPDF';
  invoiceType?: 'RE' | 'WKR' | 'SR' | 'MA' | 'TR' | 'AR' | 'ER';
  taxType?: 'default' | 'eu' | 'noteu' | 'custom';
  taxRuleId?: '1' | '2' | '3' | '4' | '5' | '11' | '17' | '18' | '19' | '20' | '21';
  taxText?: string;
  /** sevDesk 2.0: booking account number for supplier invoice vouchers, e.g. 4930 (SKR03) or 6815 (SKR04). */
  expenseAccountNumber?: string;
  /** sevDesk 2.0: expense tax rule for supplier invoice vouchers (9 = Vorsteuerabziehbare Aufwendungen). */
  expenseTaxRuleId?: '8' | '9' | '10' | '12' | '13' | '14';
  /** sevDesk 1.0 only: AccountingType id for supplier invoice vouchers. */
  expenseAccountingTypeId?: number;
  /** Status of new supplier invoice vouchers: 50 = draft, 100 = open (unpaid). */
  voucherStatus?: 50 | 100;
  defaultTaxRate?: number;
  defaultCurrency?: string;
  initialSyncLookbackHours?: number;
  maxDocumentsPerRun?: number;
  pageSize?: number;
  invoiceNumberPrefix?: string;
  fallbackContactName?: string;
  includeDraftDocuments?: boolean;
  requireProcessedDocuments?: boolean;
  enableEventSync?: boolean;
  enableInboundSync?: boolean;
  inboundInitialSyncLookbackHours?: number;
  inboundMaxDocumentsPerRun?: number;
  inboundPageSize?: number;
}

export interface HandlerResult {
  success: boolean;
  message?: string;
  error?: string;
}

export interface TestConnectionResult extends HandlerResult {
  connected?: boolean;
  bookkeepingSystemVersion?: '1.0' | '2.0' | null;
  sampleContactId?: string;
  discoveredContactPersonId?: string;
  discoveredAddressCountryId?: string;
}

export interface SyncFailure {
  documentId: string;
  error: string;
}

export interface SyncInvoicesResult extends HandlerResult {
  startedAt: string;
  completedAt: string;
  fromDate: string;
  checkpointUpdated: boolean;
  processed: number;
  synced: number;
  skipped: number;
  failed: number;
  failures: SyncFailure[];
}

export interface InboundSyncResult extends HandlerResult {
  startedAt: string;
  completedAt: string;
  fromDate: string;
  checkpointUpdated: boolean;
  processed: number;
  imported: number;
  updated: number;
  skipped: number;
  failed: number;
  failures: SyncFailure[];
}

export interface SevdeskSyncState {
  lastSuccessfulSyncAt?: string;
}

export interface SevdeskInboundSyncState {
  lastInboundSyncAt?: string;
}
