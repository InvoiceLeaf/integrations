import type { IntegrationContext } from '@invoiceleaf/integration-sdk';
import { trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { FastBillIntegrationConfig } from '../types.js';
import { FastBillClient } from './client.js';

export const SYSTEM = 'fastbill';

/** Build a client from the login email setting and the stored API key. */
export async function createFastBillClient(
  context: IntegrationContext<FastBillIntegrationConfig>
): Promise<FastBillClient> {
  const loginEmail = trimToUndefined(context.config.loginEmail);
  if (!loginEmail) {
    throw new Error('The FastBill login email is not configured.');
  }
  const apiKey = await context.credentials.getApiKey(SYSTEM);
  return new FastBillClient(loginEmail, apiKey.trim());
}
