import type { IntegrationContext, IntegrationHandler } from '@invoiceleaf/integration-sdk';
import { toErrorMessage } from '@invoiceleaf/integration-sdk';
import type { BillomatIntegrationConfig, TestConnectionResult } from '../types.js';
import type { BillomatClient } from '../billomat/client.js';
import { createBillomatClient } from '../billomat/connection.js';

export const testConnection: IntegrationHandler<
  Record<string, unknown>,
  TestConnectionResult,
  BillomatIntegrationConfig
> = async (_input, context: IntegrationContext<BillomatIntegrationConfig>): Promise<TestConnectionResult> => {
  let client: BillomatClient;
  try {
    client = await createBillomatClient(context);
  } catch (error) {
    return {
      success: false,
      invoicesReadable: false,
      error: `Billomat connection is not configured: ${toErrorMessage(error)}`,
    };
  }

  try {
    const total = await client.countInvoices();
    return {
      success: true,
      invoicesReadable: true,
      message:
        total === undefined
          ? 'Billomat connection verified: invoices are readable.'
          : `Billomat connection verified: ${total} invoice(s) are readable.`,
    };
  } catch (error) {
    return {
      success: false,
      invoicesReadable: false,
      error: `Could not read invoices from Billomat: ${toErrorMessage(error)}`,
    };
  }
};
