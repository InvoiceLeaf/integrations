import type { IntegrationContext } from '@invoiceleaf/integration-sdk';
import { trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { QontoIntegrationConfig } from '../types.js';
import type { QontoBankAccount } from './client.js';
import { QontoClient } from './client.js';

export const SYSTEM = 'qonto';

/**
 * Combine the login from the settings with the stored secret key into a
 * ready-to-use API client.
 */
export async function createQontoClient(
  context: IntegrationContext<QontoIntegrationConfig>
): Promise<QontoClient> {
  const login = trimToUndefined(context.config.login);
  if (!login) {
    throw new Error('Qonto login is not configured. Enter it in the integration settings.');
  }
  const secretKey = trimToUndefined(await context.credentials.getApiKey(SYSTEM));
  if (!secretKey) {
    throw new Error('Qonto secret key is missing. Paste it in the connection settings.');
  }
  return new QontoClient(login, secretKey);
}

/**
 * Apply the optional bank account setting (IBAN or Qonto account ID).
 * Throws when it matches none of the organization's accounts, so a typo
 * does not silently import nothing.
 */
export function selectBankAccounts(
  accounts: QontoBankAccount[],
  restriction: string | undefined
): QontoBankAccount[] {
  const wanted = trimToUndefined(restriction);
  if (!wanted) {
    return accounts;
  }
  const wantedIban = normalizeIban(wanted);
  const matches = accounts.filter(
    (account) => account.id === wanted || (account.iban !== undefined && normalizeIban(account.iban) === wantedIban)
  );
  if (matches.length === 0) {
    throw new Error(
      `No Qonto bank account matches "${wanted}". Enter the IBAN or the account ID of one of your Qonto accounts, or leave the setting empty.`
    );
  }
  return matches;
}

function normalizeIban(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase();
}
