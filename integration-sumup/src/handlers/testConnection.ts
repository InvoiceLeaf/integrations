import type { IntegrationContext, IntegrationHandler } from '@invoiceleaf/integration-sdk';
import { toErrorMessage } from '@invoiceleaf/integration-sdk';
import type { SumUpIntegrationConfig, TestConnectionResult } from '../types.js';
import { connectSumUp } from '../sumup/connection.js';
import { buildHistoryQuery } from '../sumup/client.js';

export const testConnection: IntegrationHandler<
  Record<string, unknown>,
  TestConnectionResult,
  SumUpIntegrationConfig
> = async (_input, context: IntegrationContext<SumUpIntegrationConfig>): Promise<TestConnectionResult> => {
  let merchantCode: string | undefined;
  try {
    const connection = await connectSumUp(context);
    merchantCode = connection.merchantCode;
    // The same endpoint the payment sync reads, limited to one transaction.
    await connection.client.listTransactionHistory(merchantCode, buildHistoryQuery(new Date().toISOString(), 1));
    return {
      success: true,
      merchantCode,
      message: `SumUp connection verified: the transaction history of merchant ${merchantCode} is readable.`,
    };
  } catch (error) {
    return {
      success: false,
      merchantCode,
      error: `SumUp connection failed: ${toErrorMessage(error)}`,
    };
  }
};
