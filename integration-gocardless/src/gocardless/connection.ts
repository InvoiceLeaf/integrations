import type { IntegrationContext } from '@invoiceleaf/integration-sdk';
import { trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { GoCardlessIntegrationConfig } from '../types.js';
import { GoCardlessClient } from './client.js';

export const SYSTEM = 'gocardless';

export function resolveEnvironment(config: Partial<GoCardlessIntegrationConfig>): 'live' | 'sandbox' {
  return config.environment === 'sandbox' ? 'sandbox' : 'live';
}

/** Combine the stored access token with the configured environment into an API client. */
export async function createGoCardlessClient(
  context: IntegrationContext<GoCardlessIntegrationConfig>
): Promise<GoCardlessClient> {
  const accessToken = trimToUndefined(await context.credentials.getApiKey(SYSTEM));
  if (!accessToken) {
    throw new Error('GoCardless access token is not configured. Paste it in the connection settings.');
  }
  return new GoCardlessClient(accessToken, resolveEnvironment(context.config));
}
