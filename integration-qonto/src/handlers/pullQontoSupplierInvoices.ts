import type { IntegrationContext, IntegrationHandler, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { toErrorMessage, trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { ImportRunResult, QontoIntegrationConfig } from '../types.js';
import type { QontoSupplierInvoice } from '../qonto/client.js';
import { isQontoAuthError } from '../qonto/client.js';
import { createQontoClient } from '../qonto/connection.js';
import { importAttachmentFile } from '../qonto/files.js';
import { createRunCounters, initialUpdatedAtFrom, recordFailure, syncUpdatedWindow } from '../qonto/sync.js';

const SYNC_STATE_KEY = 'qonto:supplierInvoicesUpdatedAt';

export const pullQontoSupplierInvoices: IntegrationHandler<
  ScheduleInput,
  ImportRunResult,
  QontoIntegrationConfig
> = async (_input, context: IntegrationContext<QontoIntegrationConfig>): Promise<ImportRunResult> => {
  const counters = createRunCounters();

  try {
    const client = await createQontoClient(context);

    await syncUpdatedWindow<QontoSupplierInvoice>(context, counters, {
      stateKey: SYNC_STATE_KEY,
      fallbackUpdatedAtFrom: initialUpdatedAtFrom(context.config.initialSyncLookbackDays),
      updatedAtTo: counters.startedAt,
      fetchPage: async (query) => {
        const page = await client.listSupplierInvoices(query);
        return { records: page.supplier_invoices, nextPage: page.meta.next_page };
      },
      processRecord: async (invoice) => {
        const attachmentId = trimToUndefined(invoice.attachment_id ?? undefined);
        // Discarded documents are gone in Qonto; non-financial ones are not invoices.
        if (!attachmentId || invoice.status === 'discarded' || invoice.is_attachment_non_financial === true) {
          counters.skipped += 1;
          return true;
        }
        try {
          const outcome = await importAttachmentFile(context, client, {
            attachmentId,
            externalRef: `qonto:supplier-invoice:${invoice.id}`,
            description: describeSupplierInvoice(invoice),
            metadata: {
              qontoSource: 'supplier_invoice',
              supplierInvoiceId: invoice.id,
              invoiceNumber: trimToUndefined(invoice.invoice_number ?? undefined) ?? null,
            },
          });
          if (outcome === 'imported') {
            counters.imported += 1;
          } else if (outcome === 'duplicate') {
            counters.duplicates += 1;
          } else {
            counters.unsupported += 1;
          }
          return true;
        } catch (error) {
          if (isQontoAuthError(error)) {
            throw error;
          }
          recordFailure(counters, `supplier-invoice:${invoice.id}`, error);
          context.logger.error('Qonto supplier invoice import failed', {
            supplierInvoiceId: invoice.id,
            attachmentId,
            error: toErrorMessage(error),
          });
          return false;
        }
      },
    });

    return {
      ...counters,
      completedAt: new Date().toISOString(),
      success: counters.failed === 0,
      message:
        counters.failed === 0
          ? `Imported ${counters.imported} supplier invoice(s) from Qonto.`
          : `Imported ${counters.imported} supplier invoice(s) from Qonto with ${counters.failed} failure(s).`,
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('Qonto supplier invoice import run failed', { error: message });
    return {
      ...counters,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

/** e.g. "Qonto supplier invoice: ACME GmbH, no. INV-12, 119.00 EUR, 2026-11-30" */
function describeSupplierInvoice(invoice: QontoSupplierInvoice): string {
  const parts = [trimToUndefined(invoice.supplier_name ?? undefined) ?? 'unknown supplier'];
  const invoiceNumber = trimToUndefined(invoice.invoice_number ?? undefined);
  if (invoiceNumber) {
    parts.push(`no. ${invoiceNumber}`);
  }
  const total = trimToUndefined(invoice.total_amount?.value);
  if (total) {
    const currency = trimToUndefined(invoice.total_amount?.currency);
    parts.push(currency ? `${total} ${currency}` : total);
  }
  const issueDate = trimToUndefined(invoice.issue_date ?? undefined);
  if (issueDate) {
    parts.push(issueDate);
  }
  return `Qonto supplier invoice: ${parts.join(', ')}`;
}
