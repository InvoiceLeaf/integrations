import type { IntegrationContext } from '@invoiceleaf/integration-sdk';
import type { BillomatIntegrationConfig } from '../types.js';
import { BillomatClient, normalizeBillomatId } from './client.js';

export const SYSTEM = 'billomat';

/** Build a client from the installation settings and the stored API key. */
export async function createBillomatClient(
  context: IntegrationContext<BillomatIntegrationConfig>
): Promise<BillomatClient> {
  if (!context.config.billomatId?.trim()) {
    throw new Error('The Billomat ID is not configured.');
  }
  const billomatId = normalizeBillomatId(context.config.billomatId);
  if (!billomatId) {
    throw new Error(
      `"${context.config.billomatId}" is not a valid Billomat ID. Enter the first part of your Billomat address, e.g. "mycompany" for mycompany.billomat.net.`
    );
  }
  const apiKey = await context.credentials.getApiKey(SYSTEM);
  return new BillomatClient(apiKey, billomatId);
}
