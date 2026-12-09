import type { IntegrationContext } from '@invoiceleaf/integration-sdk';
import { trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { PapierkramIntegrationConfig } from '../types.js';
import { PapierkramClient } from './client.js';

export const SYSTEM = 'papierkram';

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Accept the subdomain alone ("meinefirma") or pasted as the account URL
 * ("https://meinefirma.papierkram.de/..."), and return the bare subdomain.
 * Returns undefined for anything that is not a single valid host label, so
 * no request can be sent to a host outside papierkram.de.
 */
export function normalizeSubdomain(value: string | undefined): string | undefined {
  let host = trimToUndefined(value)?.toLowerCase();
  if (!host) {
    return undefined;
  }
  host = host.replace(/^https?:\/\//, '').split('/')[0]!;
  if (host.endsWith('.papierkram.de')) {
    host = host.slice(0, -'.papierkram.de'.length);
  }
  return HOST_LABEL.test(host) ? host : undefined;
}

/**
 * Validate the account subdomain setting and combine it with the stored API
 * token into a ready-to-use API client.
 */
export async function createPapierkramClient(
  context: IntegrationContext<PapierkramIntegrationConfig>
): Promise<PapierkramClient> {
  const subdomain = normalizeSubdomain(context.config.subdomain);
  if (!subdomain) {
    throw new Error(
      'Papierkram subdomain is missing or invalid. Enter the part before .papierkram.de of your account address in the integration settings.'
    );
  }
  const apiToken = await context.credentials.getApiKey(SYSTEM);
  return new PapierkramClient(subdomain, apiToken);
}
