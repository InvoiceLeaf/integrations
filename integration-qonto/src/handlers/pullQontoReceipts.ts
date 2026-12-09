import type { IntegrationContext, IntegrationHandler, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { firstFinite, toDateOnly, toErrorMessage, trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { ImportRunResult, QontoIntegrationConfig } from '../types.js';
import type { QontoAttachment, QontoBankAccount, QontoClient, QontoTransaction } from '../qonto/client.js';
import { isQontoAuthError } from '../qonto/client.js';
import { createQontoClient, selectBankAccounts } from '../qonto/connection.js';
import { importAttachmentFile } from '../qonto/files.js';
import type { RunCounters } from '../qonto/sync.js';
import { createRunCounters, initialUpdatedAtFrom, recordFailure, syncUpdatedWindow } from '../qonto/sync.js';

const SYNC_STATE_KEY_PREFIX = 'qonto:transactionsUpdatedAt:';

export const pullQontoReceipts: IntegrationHandler<
  ScheduleInput,
  ImportRunResult,
  QontoIntegrationConfig
> = async (_input, context: IntegrationContext<QontoIntegrationConfig>): Promise<ImportRunResult> => {
  const counters = createRunCounters();

  try {
    const client = await createQontoClient(context);
    const organization = await client.getOrganization();
    const accounts = selectBankAccounts(organization.bank_accounts ?? [], context.config.bankAccount);
    const fallbackUpdatedAtFrom = initialUpdatedAtFrom(context.config.initialSyncLookbackDays);

    for (const account of accounts) {
      if (counters.limitReached) {
        break;
      }
      try {
        await syncAccount(context, client, account, counters, fallbackUpdatedAtFrom);
      } catch (error) {
        if (isQontoAuthError(error)) {
          throw error;
        }
        recordFailure(counters, `bank-account:${account.id}`, error);
        context.logger.error('Qonto receipt import failed for a bank account', {
          bankAccountId: account.id,
          error: toErrorMessage(error),
        });
      }
    }

    return {
      ...counters,
      completedAt: new Date().toISOString(),
      success: counters.failed === 0,
      message:
        counters.failed === 0
          ? `Imported ${counters.imported} receipt(s) from ${accounts.length} Qonto account(s).`
          : `Imported ${counters.imported} receipt(s) from Qonto with ${counters.failed} failure(s).`,
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('Qonto receipt import run failed', { error: message });
    return {
      ...counters,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

async function syncAccount(
  context: IntegrationContext<QontoIntegrationConfig>,
  client: QontoClient,
  account: QontoBankAccount,
  counters: RunCounters,
  fallbackUpdatedAtFrom: string
): Promise<void> {
  await syncUpdatedWindow<QontoTransaction>(context, counters, {
    stateKey: `${SYNC_STATE_KEY_PREFIX}${account.id}`,
    fallbackUpdatedAtFrom,
    updatedAtTo: counters.startedAt,
    fetchPage: async (query) => {
      const page = await client.listTransactionsWithAttachments(account.id, query);
      return { records: page.transactions, nextPage: page.meta.next_page };
    },
    processRecord: async (transaction) => {
      let complete = true;
      const description = describeTransaction(transaction);
      for (const { attachmentId, attachment } of transactionAttachments(transaction)) {
        try {
          const outcome = await importAttachmentFile(context, client, {
            attachmentId,
            attachment,
            externalRef: `qonto:attachment:${attachmentId}`,
            description,
            metadata: {
              qontoSource: 'transaction',
              transactionId: transaction.id,
              bankAccountId: account.id,
            },
          });
          if (outcome === 'imported') {
            counters.imported += 1;
          } else if (outcome === 'duplicate') {
            counters.duplicates += 1;
          } else {
            counters.unsupported += 1;
          }
        } catch (error) {
          if (isQontoAuthError(error)) {
            throw error;
          }
          complete = false;
          recordFailure(counters, `attachment:${attachmentId}`, error);
          context.logger.error('Qonto receipt import failed', {
            transactionId: transaction.id,
            attachmentId,
            error: toErrorMessage(error),
          });
        }
      }
      return complete;
    },
  });
}

/** Attachment IDs of a transaction with the embedded metadata where the listing included it. */
function transactionAttachments(
  transaction: QontoTransaction
): Array<{ attachmentId: string; attachment?: QontoAttachment }> {
  const embedded = new Map<string, QontoAttachment>();
  for (const attachment of transaction.attachments ?? []) {
    if (attachment?.id) {
      embedded.set(attachment.id, attachment);
    }
  }
  const ids: string[] = [];
  for (const id of [...(transaction.attachment_ids ?? []), ...embedded.keys()]) {
    if (typeof id === 'string' && id.length > 0 && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids.map((attachmentId) => ({ attachmentId, attachment: embedded.get(attachmentId) }));
}

/** e.g. "Qonto transaction: Le Petit Bistro, -16.00 EUR, 2025-03-02" */
function describeTransaction(transaction: QontoTransaction): string {
  const parts = [
    trimToUndefined(transaction.clean_counterparty_name ?? undefined)
      ?? trimToUndefined(transaction.label)
      ?? 'unknown counterparty',
  ];
  const cents = firstFinite(transaction.amount_cents);
  const amount = cents !== undefined ? cents / 100 : firstFinite(transaction.amount);
  if (amount !== undefined) {
    const sign = transaction.side === 'debit' ? '-' : '';
    const currency = trimToUndefined(transaction.currency);
    parts.push(`${sign}${Math.abs(amount).toFixed(2)}${currency ? ` ${currency}` : ''}`);
  }
  const date = toDateOnly(transaction.settled_at ?? transaction.emitted_at ?? undefined);
  if (date) {
    parts.push(date);
  }
  return `Qonto transaction: ${parts.join(', ')}`;
}
