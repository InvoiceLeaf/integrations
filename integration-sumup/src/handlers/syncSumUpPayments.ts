import type { IntegrationContext, IntegrationHandler, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { firstFinite, toBoundedInt, toDateOnly, toErrorMessage, trimToUndefined } from '@invoiceleaf/integration-sdk';
import type {
  PaymentSyncResult,
  SumUpIntegrationConfig,
  SumUpTransactionSyncState,
  SyncFailure,
} from '../types.js';
import type { SumUpTransaction } from '../sumup/client.js';
import { buildHistoryQuery, majorAmountToDecimalString, nextPageQuery } from '../sumup/client.js';
import { SYSTEM, connectSumUp } from '../sumup/connection.js';
import { extractInvoiceNumberCandidates, findUnambiguousInvoice } from '../invoiceMatch.js';

const ENTITY_PAYMENT = 'payment';
const SYNC_STATE_KEY = 'sumup:transactionsSyncWindow';
const DEFAULT_LOOKBACK_DAYS = 30;
const DEFAULT_MAX_TRANSACTIONS_PER_RUN = 50;
const PAGE_SIZE = 50;
const MAX_REPORTED_FAILURES = 25;
const DAY_MS = 24 * 3600 * 1000;
/** The next window starts a little before this run, to absorb clock differences with SumUp. */
const WINDOW_OVERLAP_MS = 10 * 60 * 1000;

interface RecordOptions {
  matchInvoiceNumbers: boolean;
  recordUnmatched: boolean;
}

function validTimestamp(value: string | undefined): string | undefined {
  const trimmed = trimToUndefined(value);
  return trimmed && Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

export const syncSumUpPayments: IntegrationHandler<
  ScheduleInput,
  PaymentSyncResult,
  SumUpIntegrationConfig
> = async (_input, context: IntegrationContext<SumUpIntegrationConfig>): Promise<PaymentSyncResult> => {
  const startedAt = new Date().toISOString();
  const failures: SyncFailure[] = [];

  const resultBase: Omit<PaymentSyncResult, 'success' | 'message' | 'error'> = {
    startedAt,
    completedAt: startedAt,
    processed: 0,
    recorded: 0,
    allocated: 0,
    unmatched: 0,
    skipped: 0,
    failed: 0,
    failures,
    checkpointUpdated: false,
  };

  try {
    const { client, merchantCode } = await connectSumUp(context);

    const lookbackDays = toBoundedInt(context.config.initialSyncLookbackDays, DEFAULT_LOOKBACK_DAYS, 1, 365);
    const maxTransactionsPerRun = toBoundedInt(
      context.config.maxTransactionsPerRun,
      DEFAULT_MAX_TRANSACTIONS_PER_RUN,
      1,
      500
    );
    const options: RecordOptions = {
      matchInvoiceNumbers: context.config.matchInvoiceNumbers ?? true,
      recordUnmatched: context.config.recordUnmatchedTransactions ?? true,
    };

    let state: SumUpTransactionSyncState | null = null;
    try {
      state = await context.state.get<SumUpTransactionSyncState>(SYNC_STATE_KEY);
    } catch (stateError) {
      context.logger.warn('Could not read SumUp sync checkpoint; using fallback lookback window.', {
        key: SYNC_STATE_KEY,
        error: toErrorMessage(stateError),
      });
    }

    // A window reads every successful payment changed since `changesSince`
    // (SumUp's `changes_since` also returns older transactions whose status
    // changed since). A window that needs several runs resumes at the query
    // of its next unprocessed page; once it is complete, the next window
    // starts where this one ended.
    const now = Date.now();
    const changesSince =
      validTimestamp(state?.changesSince) ?? new Date(now - lookbackDays * DAY_MS).toISOString();
    const resumeQuery = trimToUndefined(state?.resumeQuery);
    const resumeWindowEnd = validTimestamp(state?.windowEnd);
    const resuming = resumeQuery !== undefined && resumeWindowEnd !== undefined;
    const windowEnd = resuming ? resumeWindowEnd : new Date(now - WINDOW_OVERLAP_MS).toISOString();
    let query = resuming
      ? resumeQuery
      : buildHistoryQuery(changesSince, Math.min(PAGE_SIZE, maxTransactionsPerRun));

    const saveCheckpoint = async (nextState: SumUpTransactionSyncState): Promise<void> => {
      try {
        await context.state.set<SumUpTransactionSyncState>(SYNC_STATE_KEY, nextState);
        resultBase.checkpointUpdated = true;
      } catch (stateError) {
        context.logger.warn('Could not persist SumUp sync checkpoint.', {
          key: SYNC_STATE_KEY,
          error: toErrorMessage(stateError),
        });
      }
    };

    for (;;) {
      const page = await client.listTransactionHistory(merchantCode, query);
      const items = page.items ?? [];

      let pageFailed = false;
      for (const transaction of items) {
        resultBase.processed += 1;
        try {
          const outcome = await recordTransaction(context, transaction, options);
          if (outcome === 'allocated') {
            resultBase.recorded += 1;
            resultBase.allocated += 1;
          } else if (outcome === 'unmatched') {
            resultBase.recorded += 1;
            resultBase.unmatched += 1;
          } else {
            resultBase.skipped += 1;
          }
        } catch (error) {
          pageFailed = true;
          resultBase.failed += 1;
          const externalId = transaction.transaction_id ?? transaction.id ?? transaction.transaction_code ?? 'unknown';
          if (failures.length < MAX_REPORTED_FAILURES) {
            failures.push({ externalId, reason: toErrorMessage(error) });
          }
          context.logger.error('SumUp transaction sync failed', {
            transactionId: externalId,
            error: toErrorMessage(error),
          });
        }
      }

      // A page with a failure is read again next run; recorded transactions
      // on it are skipped via mapping + externalRef dedupe.
      if (pageFailed) {
        break;
      }
      // The checkpoint moves after every completed page, so a run that is
      // cut short keeps the pages it finished.
      const next = nextPageQuery(page);
      if (!next || next === query || items.length === 0) {
        await saveCheckpoint({ changesSince: windowEnd });
        break;
      }
      await saveCheckpoint({ changesSince, windowEnd, resumeQuery: next });
      if (resultBase.processed >= maxTransactionsPerRun) {
        break;
      }
      query = next;
    }

    return {
      ...resultBase,
      completedAt: new Date().toISOString(),
      success: resultBase.failed === 0,
      message:
        resultBase.failed === 0
          ? `Recorded ${resultBase.recorded} SumUp payment(s) (${resultBase.allocated} allocated to invoices).`
          : `Recorded SumUp payments with ${resultBase.failed} failure(s).`,
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('SumUp payment sync run failed', { error: message });
    return {
      ...resultBase,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

async function recordTransaction(
  context: IntegrationContext<SumUpIntegrationConfig>,
  transaction: SumUpTransaction,
  options: RecordOptions
): Promise<'allocated' | 'unmatched' | 'skipped'> {
  const transactionId = trimToUndefined(transaction.transaction_id ?? transaction.id);
  const status = (transaction.status ?? '').toUpperCase();
  const type = (transaction.type ?? 'PAYMENT').toUpperCase();
  if (!transactionId || status !== 'SUCCESSFUL' || type !== 'PAYMENT') {
    return 'skipped';
  }
  const value = firstFinite(transaction.amount);
  if (value === undefined || value <= 0) {
    return 'skipped';
  }

  const existing = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_PAYMENT,
    externalId: transactionId,
  });
  if (existing?.localId) {
    return 'skipped';
  }

  const currency = trimToUndefined(transaction.currency)?.toUpperCase();
  if (!currency) {
    throw new Error(`SumUp transaction ${transactionId} has no currency.`);
  }
  const amount = majorAmountToDecimalString(transaction.amount);
  const paymentDate = toDateOnly(transaction.timestamp);
  if (!paymentDate) {
    throw new Error(`SumUp transaction ${transactionId} has an invalid timestamp: ${transaction.timestamp}`);
  }

  let allocatedDocumentId: string | undefined;
  if (options.matchInvoiceNumbers) {
    const candidates = extractInvoiceNumberCandidates([transaction.product_summary]);
    allocatedDocumentId = await findUnambiguousInvoice(context, candidates, currency);
  }

  if (!allocatedDocumentId && !options.recordUnmatched) {
    return 'skipped';
  }

  const transactionCode = trimToUndefined(transaction.transaction_code);
  const created = await context.payments.create({
    paymentDate,
    amount,
    currency,
    direction: 'INCOMING',
    reference: `SumUp transaction ${transactionCode ?? transactionId}`,
    notes: buildPaymentNotes(transaction),
    externalRef: `sumup:transaction:${transactionId}`,
    allocations: allocatedDocumentId ? [{ documentId: allocatedDocumentId, amount }] : undefined,
  });

  if (created.allocationError) {
    context.logger.warn('SumUp payment recorded but allocation failed; payment left unmatched.', {
      transactionId,
      paymentId: created.paymentId,
      allocationError: created.allocationError,
    });
  }

  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_PAYMENT,
    localId: created.paymentId,
    externalId: transactionId,
    metadata: {
      transactionCode: transactionCode ?? null,
      allocatedDocumentId: allocatedDocumentId ?? null,
      amount,
      currency,
      paymentType: transaction.payment_type ?? null,
      duplicate: created.duplicate,
      allocationError: created.allocationError ?? null,
    },
  });

  return allocatedDocumentId && !created.allocationError ? 'allocated' : 'unmatched';
}

function buildPaymentNotes(transaction: SumUpTransaction): string {
  const parts: string[] = [];
  const description = trimToUndefined(transaction.product_summary);
  if (description) {
    parts.push(`Description: ${description}`);
  }
  const method = [transaction.payment_type, transaction.entry_mode, transaction.card_type]
    .map((part) => trimToUndefined(part))
    .filter((part) => part !== undefined);
  parts.push(method.length > 0 ? `Method: SumUp (${method.join(', ')})` : 'Method: SumUp');
  return parts.join('\n');
}
