import type { IntegrationContext, IntegrationHandler } from '@invoiceleaf/integration-sdk';
import { toErrorMessage } from '@invoiceleaf/integration-sdk';
import type { MollieIntegrationConfig, TestConnectionResult } from '../types.js';
import { createMollieConnection } from '../mollie/connection.js';

export const testConnection: IntegrationHandler<
  Record<string, unknown>,
  TestConnectionResult,
  MollieIntegrationConfig
> = async (_input, context: IntegrationContext<MollieIntegrationConfig>): Promise<TestConnectionResult> => {
  let connection;
  try {
    connection = await createMollieConnection(context);
  } catch (error) {
    return {
      success: false,
      paymentsReadable: false,
      error: `Mollie connection is not configured: ${toErrorMessage(error)}`,
    };
  }

  try {
    await connection.client.listPayments({ limit: 1, sort: 'desc' });
  } catch (error) {
    return {
      success: false,
      paymentsReadable: false,
      mode: connection.mode,
      error: `Listing payments failed: ${toErrorMessage(error)}`,
    };
  }

  return {
    success: true,
    paymentsReadable: true,
    mode: connection.mode,
    message: `Mollie connection verified: the ${connection.mode} API key can read the payments of its website profile.`,
  };
};
