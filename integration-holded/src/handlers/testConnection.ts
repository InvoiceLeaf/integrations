import type { IntegrationContext, IntegrationHandler } from '@invoiceleaf/integration-sdk';
import { toErrorMessage } from '@invoiceleaf/integration-sdk';
import type { HoldedIntegrationConfig, TestConnectionResult } from '../types.js';
import { HoldedApiError, HoldedClient } from '../holded/client.js';

const SYSTEM = 'holded';

/**
 * Reads one invoice and one contact: the two permissions the import needs.
 * Each call counts against the Holded account's monthly API quota.
 */
export const testConnection: IntegrationHandler<
  Record<string, unknown>,
  TestConnectionResult,
  HoldedIntegrationConfig
> = async (_input, context: IntegrationContext<HoldedIntegrationConfig>): Promise<TestConnectionResult> => {
  let apiKey: string;
  try {
    apiKey = await context.credentials.getApiKey(SYSTEM);
  } catch (error) {
    return { success: false, error: `Holded API key is not available: ${toErrorMessage(error)}` };
  }

  const client = new HoldedClient(apiKey);
  try {
    await client.listInvoices({ limit: 1 });
  } catch (error) {
    return { success: false, error: permissionHint(error, 'sales:invoices.read') };
  }
  try {
    await client.listContacts(1);
  } catch (error) {
    return { success: false, error: permissionHint(error, 'contacts:contacts.read') };
  }
  return { success: true, message: 'Connected to Holded. The API key can read invoices and contacts.' };
};

function permissionHint(error: unknown, permission: string): string {
  const message = toErrorMessage(error);
  return error instanceof HoldedApiError && error.status === 403
    ? `${message.replace(/\.$/, '')}. The API key needs the ${permission} permission.`
    : message;
}
