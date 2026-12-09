import type { IntegrationContext, IntegrationHandler } from '@invoiceleaf/integration-sdk';
import { toErrorMessage } from '@invoiceleaf/integration-sdk';
import type { PapierkramIntegrationConfig, TestConnectionResult } from '../types.js';
import { createPapierkramClient } from '../papierkram/connection.js';

export const testConnection: IntegrationHandler<
  Record<string, unknown>,
  TestConnectionResult,
  PapierkramIntegrationConfig
> = async (_input, context: IntegrationContext<PapierkramIntegrationConfig>): Promise<TestConnectionResult> => {
  try {
    const client = await createPapierkramClient(context);
    // Listing invoices costs no API credits.
    await client.listInvoices({ page: 1, pageSize: 1 });
    return {
      success: true,
      invoicesReadable: true,
      message: 'Papierkram connection verified: invoices are readable.',
    };
  } catch (error) {
    return {
      success: false,
      invoicesReadable: false,
      error: toErrorMessage(error),
    };
  }
};
