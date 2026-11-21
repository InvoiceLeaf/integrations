import type { IntegrationHandler } from '@invoiceleaf/integration-sdk';
import type { FinanzOnlineConfig, PreviewZmInput, PreviewZmResult } from '../types';
import { computeZmEntries } from '../mapping/index';
import { listDocumentsInWindow, parsePeriod, toErrorMessage, zmPreviewResult } from './shared';

/**
 * Read-only preview of the ZM lines for a period. Returns JSON for the UI, the AI
 * ChatService and the tax agent (this action is NOT internal, so it is AI-callable).
 * Surfaces the `review` buckets so supplies without a usable customer UID are visible
 * before anything is filed.
 */
export const previewZm: IntegrationHandler<
  PreviewZmInput,
  PreviewZmResult,
  FinanzOnlineConfig
> = async (input, context): Promise<PreviewZmResult> => {
  try {
    const period = parsePeriod(input.period);
    const documents = await listDocumentsInWindow(context, period.startMs, period.endMs);
    return zmPreviewResult(period, computeZmEntries(documents));
  } catch (error) {
    context.logger.error('ZM preview failed', { error: toErrorMessage(error) });
    return {
      success: false,
      period: input.period,
      kennzahlen: {},
      payable: 0,
      documentCount: 0,
      error: toErrorMessage(error),
    };
  }
};
