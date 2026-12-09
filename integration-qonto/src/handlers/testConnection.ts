import type { IntegrationContext, IntegrationHandler } from '@invoiceleaf/integration-sdk';
import { toErrorMessage, trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { QontoIntegrationConfig, TestConnectionResult } from '../types.js';
import { createQontoClient, selectBankAccounts } from '../qonto/connection.js';

export const testConnection: IntegrationHandler<
  Record<string, unknown>,
  TestConnectionResult,
  QontoIntegrationConfig
> = async (_input, context: IntegrationContext<QontoIntegrationConfig>): Promise<TestConnectionResult> => {
  let client;
  try {
    client = await createQontoClient(context);
  } catch (error) {
    return {
      success: false,
      bankAccounts: 0,
      error: `Qonto connection is not configured: ${toErrorMessage(error)}`,
    };
  }

  try {
    const organization = await client.getOrganization();
    const accounts = organization.bank_accounts ?? [];
    const organizationName =
      trimToUndefined(organization.name) ?? trimToUndefined(organization.legal_name ?? undefined) ?? organization.slug;
    const selected = selectBankAccounts(accounts, context.config.bankAccount);
    const scope =
      selected.length === accounts.length
        ? `${accounts.length} bank account(s)`
        : `${selected.length} of ${accounts.length} bank account(s) selected`;
    return {
      success: true,
      organizationName,
      bankAccounts: accounts.length,
      message: `Connected to Qonto organization ${organizationName ?? organization.id} with ${scope}.`,
    };
  } catch (error) {
    return {
      success: false,
      bankAccounts: 0,
      error: toErrorMessage(error),
    };
  }
};
