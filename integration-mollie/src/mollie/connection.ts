import type { IntegrationContext } from '@invoiceleaf/integration-sdk';
import { trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { MollieIntegrationConfig, MollieMode } from '../types.js';
import { MollieClient } from './client.js';

export const SYSTEM = 'mollie';

export interface MollieConnection {
  client: MollieClient;
  /** Live and test keys see separate payments; the key prefix tells which. */
  mode: MollieMode;
}

/**
 * Read the stored API key and check it is a website profile API key
 * (`live_...` or `test_...`). Access tokens (`access_...`) are rejected:
 * organization-level tokens need `profileId` and `testmode` query
 * parameters, which this integration does not send.
 */
export async function createMollieConnection(
  context: IntegrationContext<MollieIntegrationConfig>
): Promise<MollieConnection> {
  const apiKey = trimToUndefined(await context.credentials.getApiKey(SYSTEM));
  if (!apiKey) {
    throw new Error('Mollie API key is not configured. Paste it in the connection settings.');
  }
  const mode: MollieMode | undefined = apiKey.startsWith('live_')
    ? 'live'
    : apiKey.startsWith('test_')
      ? 'test'
      : undefined;
  if (!mode) {
    throw new Error(
      'The Mollie API key must start with live_ or test_. Copy the API key of your website profile from Developers > API keys in the Mollie Web App.'
    );
  }
  return { client: new MollieClient(apiKey), mode };
}
