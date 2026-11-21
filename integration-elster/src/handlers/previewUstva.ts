import type { IntegrationHandler } from '@invoiceleaf/integration-sdk';
import type { ElsterIntegrationConfig, PreviewUstvaInput, PreviewUstvaResult } from '../types.js';
import {
  computeUstvaKennzahlen,
  listDocumentsInWindow,
  parsePeriod,
  toErrorMessage,
  ustvaPreviewResult,
} from './shared.js';

/**
 * Read-only preview of the USt-VA Kennzahlen for a period. Returns JSON for the UI
 * and the AI ChatService (this action is NOT internal, so it is AI-callable).
 */
export const previewUstva: IntegrationHandler<
  PreviewUstvaInput,
  PreviewUstvaResult,
  ElsterIntegrationConfig
> = async (input, context): Promise<PreviewUstvaResult> => {
  try {
    const period = parsePeriod(input.period);
    const documents = await listDocumentsInWindow(context, period.startMs, period.endMs);
    return ustvaPreviewResult(period, computeUstvaKennzahlen(documents));
  } catch (error) {
    context.logger.error('USt-VA preview failed', { error: toErrorMessage(error) });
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
