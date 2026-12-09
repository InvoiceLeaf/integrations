import type { IntegrationContext, IntegrationHandler } from '@invoiceleaf/integration-sdk';
import { toErrorMessage } from '@invoiceleaf/integration-sdk';
import type { TestConnectionResult, WeclappIntegrationConfig } from '../types.js';
import { createWeclappClient } from '../weclapp/connection.js';

export const testConnection: IntegrationHandler<
  Record<string, unknown>,
  TestConnectionResult,
  WeclappIntegrationConfig
> = async (_input, context: IntegrationContext<WeclappIntegrationConfig>): Promise<TestConnectionResult> => {
  let invoicesReadable = false;
  let openItemsReadable = false;
  const errors: string[] = [];

  try {
    const client = await createWeclappClient(context);

    try {
      await client.probe('salesInvoice');
      invoicesReadable = true;
    } catch (error) {
      errors.push(`Sales invoices: ${toErrorMessage(error)}`);
    }

    // Payments are read from the open items; without access they are not recorded.
    if (invoicesReadable) {
      try {
        await client.probe('salesOpenItem');
        openItemsReadable = true;
      } catch (error) {
        errors.push(`Open items: ${toErrorMessage(error)}`);
      }
    }
  } catch (error) {
    return { success: false, invoicesReadable, openItemsReadable, error: toErrorMessage(error) };
  }

  const success = invoicesReadable && openItemsReadable;
  return {
    success,
    invoicesReadable,
    openItemsReadable,
    message: success ? 'weclapp connection verified: sales invoices and open items are readable.' : undefined,
    error: success ? undefined : errors.join(' | '),
  };
};
