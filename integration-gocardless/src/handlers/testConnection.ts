import type { IntegrationContext, IntegrationHandler } from '@invoiceleaf/integration-sdk';
import { toErrorMessage } from '@invoiceleaf/integration-sdk';
import type { GoCardlessIntegrationConfig, TestConnectionResult } from '../types.js';
import { createGoCardlessClient, resolveEnvironment } from '../gocardless/connection.js';

export const testConnection: IntegrationHandler<
  Record<string, unknown>,
  TestConnectionResult,
  GoCardlessIntegrationConfig
> = async (_input, context: IntegrationContext<GoCardlessIntegrationConfig>): Promise<TestConnectionResult> => {
  const environment = resolveEnvironment(context.config);
  try {
    const client = await createGoCardlessClient(context);
    // The same endpoint the payment sync reads, limited to one event.
    await client.listPaymentConfirmedEvents({ limit: 1 });
    return {
      success: true,
      environment,
      message: `GoCardless connection verified (${environment}): payment events are readable.`,
    };
  } catch (error) {
    return {
      success: false,
      environment,
      error: `GoCardless connection failed (${environment}): ${toErrorMessage(error)}`,
    };
  }
};
