import type { IntegrationContext } from '@invoiceleaf/integration-sdk';
import { trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { SumUpIntegrationConfig } from '../types.js';
import { SumUpClient } from './client.js';

export const SYSTEM = 'sumup';

export interface SumUpConnection {
  client: SumUpClient;
  merchantCode: string;
}

/**
 * Create an API client from the stored key and resolve the merchant code:
 * the configured one, or else the only merchant account the key can access.
 */
export async function connectSumUp(context: IntegrationContext<SumUpIntegrationConfig>): Promise<SumUpConnection> {
  const apiKey = trimToUndefined(await context.credentials.getApiKey(SYSTEM));
  if (!apiKey) {
    throw new Error('SumUp API key is not configured. Paste it in the connection settings.');
  }
  const client = new SumUpClient(apiKey);

  const configured = trimToUndefined(context.config.merchantCode);
  if (configured) {
    return { client, merchantCode: configured };
  }

  const merchants = new Map<string, string>();
  for (const membership of await client.listMerchantMemberships()) {
    const code = trimToUndefined(membership.resource?.id ?? undefined);
    if (code) {
      merchants.set(code, trimToUndefined(membership.resource?.name ?? undefined) ?? code);
    }
  }
  if (merchants.size === 1) {
    return { client, merchantCode: [...merchants.keys()][0]! };
  }
  if (merchants.size === 0) {
    throw new Error(
      'The SumUp API key has no merchant account. Enter the merchant code in the integration settings.'
    );
  }
  const list = [...merchants].map(([code, name]) => `${name} (${code})`).join(', ');
  throw new Error(
    `The SumUp API key has access to several merchant accounts: ${list}. Enter the merchant code to sync in the integration settings.`
  );
}
