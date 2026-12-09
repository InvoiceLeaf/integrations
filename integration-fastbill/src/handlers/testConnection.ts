import type { IntegrationContext, IntegrationHandler } from '@invoiceleaf/integration-sdk';
import { toErrorMessage } from '@invoiceleaf/integration-sdk';
import type { FastBillIntegrationConfig, TestConnectionResult } from '../types.js';
import type { FastBillClient } from '../fastbill/client.js';
import { createFastBillClient } from '../fastbill/connection.js';

export const testConnection: IntegrationHandler<
  Record<string, unknown>,
  TestConnectionResult,
  FastBillIntegrationConfig
> = async (_input, context: IntegrationContext<FastBillIntegrationConfig>): Promise<TestConnectionResult> => {
  let client: FastBillClient;
  try {
    client = await createFastBillClient(context);
  } catch (error) {
    return {
      success: false,
      invoicesReadable: false,
      error: `FastBill connection is not configured: ${toErrorMessage(error)}`,
    };
  }

  try {
    await client.checkInvoicesReadable();
    return {
      success: true,
      invoicesReadable: true,
      message: 'FastBill connection verified: invoices are readable.',
    };
  } catch (error) {
    return {
      success: false,
      invoicesReadable: false,
      error: `Could not read invoices from FastBill: ${toErrorMessage(error)}`,
    };
  }
};
