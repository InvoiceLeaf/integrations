import type { IntegrationContext } from '@invoiceleaf/integration-sdk';
import { trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { WeclappIntegrationConfig } from '../types.js';
import { WeclappClient } from './client.js';

export const SYSTEM = 'weclapp';

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Accept the tenant alone ("meinefirma") or pasted as the weclapp URL
 * ("https://meinefirma.weclapp.com/webapp/..."), and return the bare tenant.
 * Returns undefined for anything that is not a single valid host label, so
 * no request can be sent to a host outside weclapp.com.
 */
export function normalizeTenant(value: string | undefined): string | undefined {
  let host = trimToUndefined(value)?.toLowerCase();
  if (!host) {
    return undefined;
  }
  host = host.replace(/^https?:\/\//, '').split('/')[0]!;
  if (host.endsWith('.weclapp.com')) {
    host = host.slice(0, -'.weclapp.com'.length);
  }
  return HOST_LABEL.test(host) ? host : undefined;
}

/**
 * Validate the tenant setting and combine it with the stored API token into a
 * ready-to-use API client.
 */
export async function createWeclappClient(context: IntegrationContext<WeclappIntegrationConfig>): Promise<WeclappClient> {
  const tenant = normalizeTenant(context.config.tenant);
  if (!tenant) {
    throw new Error(
      'weclapp tenant is missing or invalid. Enter the part before .weclapp.com of your weclapp address in the integration settings.'
    );
  }
  const apiToken = await context.credentials.getApiKey(SYSTEM);
  return new WeclappClient(tenant, apiToken);
}
