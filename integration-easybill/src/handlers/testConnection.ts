import type { IntegrationContext, IntegrationHandler } from '@invoiceleaf/integration-sdk';
import { toErrorMessage } from '@invoiceleaf/integration-sdk';
import type { EasybillIntegrationConfig, TestConnectionResult } from '../types.js';
import { EasybillApiError, EasybillClient } from '../easybill/client.js';

const SYSTEM = 'easybill';

export const testConnection: IntegrationHandler<
  Record<string, unknown>,
  TestConnectionResult,
  EasybillIntegrationConfig
> = async (_input, context: IntegrationContext<EasybillIntegrationConfig>): Promise<TestConnectionResult> => {
  let apiKey: string;
  try {
    apiKey = await context.credentials.getApiKey(SYSTEM);
  } catch (error) {
    return { success: false, error: `easybill API key is not available: ${toErrorMessage(error)}` };
  }

  try {
    const invoiceCount = await new EasybillClient(apiKey).countInvoices();
    return {
      success: true,
      invoiceCount,
      message: `easybill connection verified: the API key can read invoices (${invoiceCount} finalized invoice(s) found).`,
    };
  } catch (error) {
    return { success: false, error: describeError(error) };
  }
};

function describeError(error: unknown): string {
  if (error instanceof EasybillApiError && error.status === 401) {
    return 'easybill rejected the API key (HTTP 401). Copy it again from Profil und Einstellungen > API Key in easybill, or generate a new key there.';
  }
  if (error instanceof EasybillApiError && error.status === 429) {
    return "easybill's request limit was reached (HTTP 429). Try again in a minute.";
  }
  return `easybill connection failed: ${toErrorMessage(error)}`;
}
