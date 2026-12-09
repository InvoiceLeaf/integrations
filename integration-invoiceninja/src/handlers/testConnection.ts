import type { IntegrationContext, IntegrationHandler } from '@invoiceleaf/integration-sdk';
import { toErrorMessage, trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { InvoiceNinjaIntegrationConfig, TestConnectionResult } from '../types.js';
import { InvoiceNinjaClient, normalizeBaseUrl } from '../invoiceninja/client.js';

const SYSTEM = 'invoiceninja';

export const testConnection: IntegrationHandler<
  Record<string, unknown>,
  TestConnectionResult,
  InvoiceNinjaIntegrationConfig
> = async (_input, context: IntegrationContext<InvoiceNinjaIntegrationConfig>): Promise<TestConnectionResult> => {
  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(context.config.baseUrl);
  } catch (error) {
    return { success: false, error: toErrorMessage(error) };
  }

  let apiToken: string;
  try {
    apiToken = await context.credentials.getApiKey(SYSTEM);
  } catch (error) {
    return { success: false, baseUrl, error: `Invoice Ninja API token is not available: ${toErrorMessage(error)}` };
  }

  try {
    const ping = await new InvoiceNinjaClient(apiToken, baseUrl).ping();
    const companyName = trimToUndefined(ping.company_name);
    return {
      success: true,
      baseUrl,
      companyName,
      message: companyName
        ? `Connected to the Invoice Ninja company "${companyName}" at ${baseUrl}.`
        : `Connected to Invoice Ninja at ${baseUrl}.`,
    };
  } catch (error) {
    return { success: false, baseUrl, error: toErrorMessage(error) };
  }
};
