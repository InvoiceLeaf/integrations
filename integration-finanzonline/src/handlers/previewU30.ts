import type { IntegrationHandler } from '@invoiceleaf/integration-sdk';
import type { FinanzOnlineConfig, PreviewU30Input, PreviewU30Result } from '../types';
import { computeU30 } from '../mapping/index';
import { listDocumentsInWindow, parsePeriod, toErrorMessage, u30PreviewResult } from './shared';

/**
 * Read-only preview of the U30 Kennzahlen for a period. Returns JSON for the UI and
 * the AI ChatService (this action is NOT internal, so it is AI-callable). Surfaces
 * the `review` buckets so unmapped documents are visible before any file is filed.
 */
export const previewU30: IntegrationHandler<
  PreviewU30Input,
  PreviewU30Result,
  FinanzOnlineConfig
> = async (input, context): Promise<PreviewU30Result> => {
  try {
    const period = parsePeriod(input.period);
    const documents = await listDocumentsInWindow(context, period.startMs, period.endMs);
    return u30PreviewResult(period, computeU30(documents));
  } catch (error) {
    context.logger.error('U30 preview failed', { error: toErrorMessage(error) });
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
