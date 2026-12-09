import type { Document, IntegrationContext, IntegrationHandler, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { firstFinite, toBoundedInt, toDateOnly, toErrorMessage, trimToUndefined } from '@invoiceleaf/integration-sdk';
import type {
  MollieIntegrationConfig,
  MollieMode,
  MolliePaymentSyncState,
  PaymentSyncResult,
} from '../types.js';
import type { MollieClient, MolliePayment } from '../mollie/client.js';
import { MollieApiError } from '../mollie/client.js';
import { SYSTEM, createMollieConnection } from '../mollie/connection.js';

const ENTITY_PAYMENT = 'payment';
const SYNC_STATE_KEY = 'mollie:paymentSync';
const DEFAULT_LOOKBACK_DAYS = 30;
const DEFAULT_MAX_PAYMENTS_PER_RUN = 100;
const DAY_MS = 24 * 3600 * 1000;
/** Mollie's maximum page size. */
const PAGE_SIZE = 250;
/** Caps the first run's backwards scan at 5,000 payments. */
const MAX_INITIAL_PAGES = 20;
const MAX_REPORTED_FAILURES = 25;
const MATCH_LOOKUP_LIMIT = 10;
const MAX_INVOICE_NUMBER_CANDIDATES = 5;
/** Statuses that can still turn into `paid`. */
const NON_FINAL_STATUSES = new Set(['open', 'pending', 'authorized']);
const TOKEN_SEPARATOR = /[\s,;:()[\]{}<>"'#|]+/;
const EDGE_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

interface RecordOptions {
  matchByInvoiceNumber: boolean;
  recordUnmatched: boolean;
}

type MutableResult = Omit<PaymentSyncResult, 'success' | 'message' | 'error'>;
type RecordOutcome = 'allocated' | 'unmatched' | 'skipped';

export const syncMolliePayments: IntegrationHandler<
  ScheduleInput,
  PaymentSyncResult,
  MollieIntegrationConfig
> = async (_input, context: IntegrationContext<MollieIntegrationConfig>): Promise<PaymentSyncResult> => {
  const startedAt = new Date().toISOString();
  const result: MutableResult = {
    startedAt,
    completedAt: startedAt,
    processed: 0,
    recorded: 0,
    allocated: 0,
    unmatched: 0,
    skipped: 0,
    pending: 0,
    failed: 0,
    failures: [],
    checkpointUpdated: false,
  };

  try {
    const { client, mode } = await createMollieConnection(context);

    const lookbackDays = toBoundedInt(context.config.initialSyncLookbackDays, DEFAULT_LOOKBACK_DAYS, 1, 365);
    const maxPaymentsPerRun = toBoundedInt(
      context.config.maxPaymentsPerRun,
      DEFAULT_MAX_PAYMENTS_PER_RUN,
      1,
      1000
    );
    const options: RecordOptions = {
      matchByInvoiceNumber: context.config.matchByInvoiceNumber ?? true,
      recordUnmatched: context.config.recordUnmatchedPayments ?? true,
    };

    const state = await readState(context, mode);
    const pendingIds = new Set(state?.pendingPaymentIds ?? []);

    // Payments that were open, pending or authorized in an earlier run. Bank
    // transfers stay open for up to 14 days and direct debits pending for
    // several days, so they are re-checked one by one until they are final.
    for (const paymentId of state?.pendingPaymentIds ?? []) {
      result.processed += 1;
      try {
        const payment = await client.getPayment(paymentId);
        if (NON_FINAL_STATUSES.has(payment.status)) {
          continue;
        }
        tally(result, payment.status === 'paid' ? await recordPayment(context, payment, options) : 'skipped');
        pendingIds.delete(paymentId);
      } catch (error) {
        if (error instanceof MollieApiError && error.status === 404) {
          context.logger.warn('Pending Mollie payment is not available to this API key; it is no longer tracked.', {
            paymentId,
          });
          pendingIds.delete(paymentId);
          continue;
        }
        recordFailure(context, result, paymentId, error);
      }
    }

    // Payments created since the checkpoint, oldest first.
    const payments = state
      ? await listPaymentsAfter(client, state.lastPaymentId, maxPaymentsPerRun)
      : await listPaymentsSince(context, client, Date.now() - lookbackDays * DAY_MS);

    let lastPaymentId = state?.lastPaymentId;
    let sawFailure = false;
    for (const payment of payments.slice(0, maxPaymentsPerRun)) {
      result.processed += 1;
      try {
        if (NON_FINAL_STATUSES.has(payment.status)) {
          pendingIds.add(payment.id);
        } else if (payment.status === 'paid') {
          tally(result, await recordPayment(context, payment, options));
        } else {
          result.skipped += 1;
        }
        if (!sawFailure) {
          lastPaymentId = payment.id;
        }
      } catch (error) {
        sawFailure = true;
        recordFailure(context, result, payment.id, error);
      }
    }

    // The checkpoint only moves across the contiguous, fully processed
    // prefix; failed payments are retried next run (payment creation is
    // idempotent via mapping and externalRef dedupe).
    result.pending = pendingIds.size;
    const checkpointMoved = lastPaymentId !== undefined && lastPaymentId !== state?.lastPaymentId;
    if (lastPaymentId && (checkpointMoved || !sameIds(pendingIds, state?.pendingPaymentIds ?? []))) {
      try {
        await context.state.set<MolliePaymentSyncState>(SYNC_STATE_KEY, {
          mode,
          lastPaymentId,
          pendingPaymentIds: [...pendingIds],
        });
        result.checkpointUpdated = checkpointMoved;
      } catch (stateError) {
        context.logger.warn('Could not persist Mollie payment sync checkpoint.', {
          key: SYNC_STATE_KEY,
          error: toErrorMessage(stateError),
        });
      }
    }

    return {
      ...result,
      completedAt: new Date().toISOString(),
      success: result.failed === 0,
      message:
        result.failed === 0
          ? `Recorded ${result.recorded} Mollie payment(s) (${result.allocated} allocated to invoices).`
          : `Recorded Mollie payments with ${result.failed} failure(s).`,
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('Mollie payment sync run failed', { error: message });
    return {
      ...result,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

async function readState(
  context: IntegrationContext<MollieIntegrationConfig>,
  mode: MollieMode
): Promise<MolliePaymentSyncState | null> {
  try {
    const state = await context.state.get<MolliePaymentSyncState>(SYNC_STATE_KEY);
    const lastPaymentId = trimToUndefined(state?.lastPaymentId);
    if (!state || !lastPaymentId) {
      return null;
    }
    if (state.mode !== mode) {
      // Live and test keys see different payments, so the stored IDs mean nothing to the new key.
      context.logger.info('Mollie API key mode changed; starting again from the lookback window.', {
        previousMode: state.mode,
        mode,
      });
      return null;
    }
    return { mode, lastPaymentId, pendingPaymentIds: state.pendingPaymentIds ?? [] };
  } catch (stateError) {
    context.logger.warn('Could not read Mollie payment sync checkpoint; using the lookback window.', {
      key: SYNC_STATE_KEY,
      error: toErrorMessage(stateError),
    });
    return null;
  }
}

/**
 * First run: walk back from the newest payment until one is older than the
 * lookback window, then return the window oldest first.
 */
async function listPaymentsSince(
  context: IntegrationContext<MollieIntegrationConfig>,
  client: MollieClient,
  sinceMs: number
): Promise<MolliePayment[]> {
  const collected: MolliePayment[] = [];
  let from: string | undefined;
  for (let page = 0; page < MAX_INITIAL_PAGES; page += 1) {
    const result = await client.listPayments({ from, limit: PAGE_SIZE, sort: 'desc' });
    for (const payment of result.payments) {
      if (Date.parse(payment.createdAt) < sinceMs) {
        return collected.reverse();
      }
      collected.push(payment);
    }
    if (!result.nextFrom) {
      return collected.reverse();
    }
    from = result.nextFrom;
  }
  context.logger.warn('The lookback window holds more Mollie payments than one run reads; starting from the oldest one read.', {
    paymentsRead: collected.length,
  });
  return collected.reverse();
}

/**
 * Later runs: payments created after the checkpoint payment, oldest first.
 * `from` is inclusive, so the first page starts with the checkpoint payment.
 */
async function listPaymentsAfter(
  client: MollieClient,
  lastPaymentId: string,
  max: number
): Promise<MolliePayment[]> {
  const collected: MolliePayment[] = [];
  let from: string | null = lastPaymentId;
  while (from && collected.length < max) {
    const page = await client.listPayments({
      from,
      limit: Math.min(PAGE_SIZE, max - collected.length + 1),
      sort: 'asc',
    });
    for (const payment of page.payments) {
      if (payment.id !== lastPaymentId) {
        collected.push(payment);
      }
    }
    from = page.nextFrom;
  }
  return collected.slice(0, max);
}

async function recordPayment(
  context: IntegrationContext<MollieIntegrationConfig>,
  payment: MolliePayment,
  options: RecordOptions
): Promise<RecordOutcome> {
  const existing = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_PAYMENT,
    externalId: payment.id,
  });
  if (existing?.localId) {
    return 'skipped';
  }

  const amount = trimToUndefined(payment.amount?.value);
  const amountValue = firstFinite(amount);
  if (amount === undefined || amountValue === undefined) {
    throw new Error(`Mollie payment ${payment.id} has no valid amount.`);
  }
  if (amountValue <= 0) {
    return 'skipped';
  }
  const currency = trimToUndefined(payment.amount?.currency)?.toUpperCase();
  if (!currency) {
    throw new Error(`Mollie payment ${payment.id} has no currency.`);
  }
  const paymentDate = toDateOnly(payment.paidAt ?? undefined) ?? toDateOnly(payment.createdAt);
  if (!paymentDate) {
    throw new Error(`Mollie payment ${payment.id} has an invalid createdAt: ${payment.createdAt}`);
  }

  const match = options.matchByInvoiceNumber ? await findInvoiceMatch(context, payment, currency) : undefined;
  if (!match && !options.recordUnmatched) {
    return 'skipped';
  }

  const created = await context.payments.create({
    paymentDate,
    amount,
    currency,
    direction: 'INCOMING',
    reference: `Mollie payment ${payment.id}`,
    notes: buildPaymentNotes(payment),
    externalRef: `mollie:payment:${payment.id}`,
    allocations: match ? [{ documentId: match.documentId, amount }] : undefined,
  });

  if (created.allocationError) {
    context.logger.warn('Mollie payment recorded but allocation failed; payment left unmatched.', {
      paymentId: payment.id,
      localPaymentId: created.paymentId,
      allocationError: created.allocationError,
    });
  }

  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_PAYMENT,
    localId: created.paymentId,
    externalId: payment.id,
    metadata: {
      description: trimToUndefined(payment.description ?? undefined) ?? null,
      method: payment.method ?? null,
      mode: payment.mode ?? null,
      invoiceNumber: match?.invoiceNumber ?? null,
      allocatedDocumentId: match?.documentId ?? null,
      amount,
      currency,
      duplicate: created.duplicate,
      allocationError: created.allocationError ?? null,
    },
  });

  return match && !created.allocationError ? 'allocated' : 'unmatched';
}

/**
 * Finds the one open InvoiceLeaf document, in the payment's currency, whose
 * invoice number appears in the payment description or metadata. Zero or
 * several matching documents leave the payment unallocated.
 */
async function findInvoiceMatch(
  context: IntegrationContext<MollieIntegrationConfig>,
  payment: MolliePayment,
  currency: string
): Promise<{ documentId: string; invoiceNumber: string } | undefined> {
  const matches = new Map<string, string>();
  for (const candidate of invoiceNumberCandidates(payment)) {
    const documents = await context.data.listDocuments({ search: candidate, limit: MATCH_LOOKUP_LIMIT });
    for (const document of documents.items) {
      if (
        trimToUndefined(document.invoiceId) === candidate &&
        isOpen(document) &&
        trimToUndefined(document.currency?.code)?.toUpperCase() === currency
      ) {
        matches.set(document.id, candidate);
      }
    }
  }
  if (matches.size !== 1) {
    return undefined;
  }
  const [documentId, invoiceNumber] = [...matches.entries()][0]!;
  return { documentId, invoiceNumber };
}

function isOpen(document: Document): boolean {
  return document.paymentStatus !== 'PAID' && document.documentStatus !== 'CANCELLED';
}

/**
 * Invoice number candidates: every word containing a digit in the
 * description and in the metadata values, without surrounding punctuation
 * (e.g. "RE-2026-001" in "Invoice RE-2026-001.").
 */
function invoiceNumberCandidates(payment: MolliePayment): string[] {
  const candidates = new Set<string>();
  const addValue = (value: unknown): void => {
    const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
    if (typeof text !== 'string') {
      return;
    }
    for (const token of text.split(TOKEN_SEPARATOR)) {
      const word = token.replace(EDGE_PUNCTUATION, '');
      if (/\d/.test(word)) {
        candidates.add(word);
      }
    }
  };

  addValue(payment.description);
  const metadata = payment.metadata;
  if (Array.isArray(metadata)) {
    metadata.forEach(addValue);
  } else if (metadata !== null && typeof metadata === 'object') {
    Object.values(metadata).forEach(addValue);
  } else {
    addValue(metadata);
  }
  return [...candidates].slice(0, MAX_INVOICE_NUMBER_CANDIDATES);
}

function buildPaymentNotes(payment: MolliePayment): string {
  const parts: string[] = [];
  const description = trimToUndefined(payment.description ?? undefined);
  if (description) {
    parts.push(description);
  }
  const method = trimToUndefined(payment.method ?? undefined);
  if (method) {
    parts.push(`Method: ${method}`);
  }
  const name = payerName(payment);
  const email = payerEmail(payment);
  if (name && email) {
    parts.push(`Payer: ${name} (${email})`);
  } else if (name) {
    parts.push(`Payer: ${name}`);
  } else if (email) {
    parts.push(`Payer: ${email}`);
  }
  if (payment.mode === 'test') {
    parts.push('Mollie test mode payment');
  }
  return parts.join('\n');
}

function payerName(payment: MolliePayment): string | undefined {
  const details = payment.details;
  const address = payment.billingAddress;
  const fullName = [address?.givenName, address?.familyName]
    .map((part) => trimToUndefined(part ?? undefined))
    .filter((part): part is string => part !== undefined)
    .join(' ');
  return (
    trimToUndefined(details?.consumerName ?? undefined) ??
    trimToUndefined(details?.cardHolder ?? undefined) ??
    trimToUndefined(fullName) ??
    trimToUndefined(address?.organizationName ?? undefined)
  );
}

function payerEmail(payment: MolliePayment): string | undefined {
  // For PayPal, Mollie reports the payer's email address as the consumer account.
  return (
    trimToUndefined(payment.billingAddress?.email ?? undefined) ??
    (payment.method === 'paypal' ? trimToUndefined(payment.details?.consumerAccount ?? undefined) : undefined)
  );
}

function tally(result: MutableResult, outcome: RecordOutcome): void {
  if (outcome === 'allocated') {
    result.recorded += 1;
    result.allocated += 1;
  } else if (outcome === 'unmatched') {
    result.recorded += 1;
    result.unmatched += 1;
  } else {
    result.skipped += 1;
  }
}

function recordFailure(
  context: IntegrationContext<MollieIntegrationConfig>,
  result: MutableResult,
  paymentId: string,
  error: unknown
): void {
  result.failed += 1;
  if (result.failures.length < MAX_REPORTED_FAILURES) {
    result.failures.push({ externalId: paymentId, reason: toErrorMessage(error) });
  }
  context.logger.error('Mollie payment sync failed', { paymentId, error: toErrorMessage(error) });
}

function sameIds(ids: Set<string>, previous: string[]): boolean {
  return ids.size === previous.length && previous.every((id) => ids.has(id));
}
