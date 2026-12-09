import type { IntegrationContext, IntegrationHandler, ScheduleInput } from '@invoiceleaf/integration-sdk';
import { toBoundedInt, toDateOnly, toErrorMessage, trimToUndefined } from '@invoiceleaf/integration-sdk';
import type {
  GoCardlessIntegrationConfig,
  GoCardlessPaymentSyncState,
  PaymentSyncResult,
  SyncFailure,
} from '../types.js';
import type { GoCardlessClient, GoCardlessCustomer, GoCardlessEvent, GoCardlessPayment } from '../gocardless/client.js';
import { minorUnitsToDecimalString } from '../gocardless/client.js';
import { SYSTEM, createGoCardlessClient } from '../gocardless/connection.js';
import { extractInvoiceNumberCandidates, findUnambiguousInvoice } from '../invoiceMatch.js';

const ENTITY_PAYMENT = 'payment';
const SYNC_STATE_KEY = 'gocardless:paymentEventsLastSyncAt';
const DEFAULT_LOOKBACK_DAYS = 30;
const DEFAULT_MAX_PAYMENTS_PER_RUN = 50;
const PAGE_SIZE = 500;
const MAX_REPORTED_FAILURES = 25;
/** Statuses of a payment that was collected and has not failed or been charged back since. */
const COLLECTED_STATUSES = new Set(['confirmed', 'paid_out']);

interface RecordOptions {
  matchInvoiceNumbers: boolean;
  recordUnmatched: boolean;
}

interface RunCaches {
  payments: Map<string, GoCardlessPayment>;
  payers: Map<string, GoCardlessCustomer | null>;
}

export const syncGoCardlessPayments: IntegrationHandler<
  ScheduleInput,
  PaymentSyncResult,
  GoCardlessIntegrationConfig
> = async (_input, context: IntegrationContext<GoCardlessIntegrationConfig>): Promise<PaymentSyncResult> => {
  const startedAt = new Date().toISOString();
  const failures: SyncFailure[] = [];

  const resultBase: Omit<PaymentSyncResult, 'success' | 'message' | 'error'> = {
    startedAt,
    completedAt: startedAt,
    processed: 0,
    recorded: 0,
    allocated: 0,
    unmatched: 0,
    skipped: 0,
    failed: 0,
    failures,
    checkpointUpdated: false,
  };

  try {
    const client = await createGoCardlessClient(context);

    const lookbackDays = toBoundedInt(context.config.initialSyncLookbackDays, DEFAULT_LOOKBACK_DAYS, 1, 365);
    const maxPaymentsPerRun = toBoundedInt(context.config.maxPaymentsPerRun, DEFAULT_MAX_PAYMENTS_PER_RUN, 1, 500);
    const options: RecordOptions = {
      matchInvoiceNumbers: context.config.matchInvoiceNumbers ?? true,
      recordUnmatched: context.config.recordUnmatchedPayments ?? true,
    };

    let createdAtGte = new Date(Date.now() - lookbackDays * 24 * 3600 * 1000).toISOString();
    try {
      const syncState = await context.state.get<GoCardlessPaymentSyncState>(SYNC_STATE_KEY);
      const checkpoint = trimToUndefined(syncState?.lastEventCreatedAt);
      if (checkpoint && Number.isFinite(Date.parse(checkpoint))) {
        createdAtGte = checkpoint;
      }
    } catch (stateError) {
      context.logger.warn('Could not read GoCardless payment sync checkpoint; using fallback lookback window.', {
        key: SYNC_STATE_KEY,
        error: toErrorMessage(stateError),
      });
    }

    // GoCardless lists events newest first, so walk every page of the window
    // and keep only the oldest events this run can process. The filter is
    // inclusive (created_at[gte]), so the checkpoint event is fetched again
    // next run and skipped via mapping dedupe.
    const caches: RunCaches = { payments: new Map(), payers: new Map() };
    let events: GoCardlessEvent[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await client.listPaymentConfirmedEvents({ createdAtGte, after, limit: PAGE_SIZE });
      for (const payment of page.linked?.payments ?? []) {
        caches.payments.set(payment.id, payment);
      }
      events = events
        .concat(page.events)
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
        .slice(0, maxPaymentsPerRun);
      const kept = new Set(events.map((event) => event.links?.payment));
      for (const paymentId of caches.payments.keys()) {
        if (!kept.has(paymentId)) caches.payments.delete(paymentId);
      }
      const next = page.meta?.cursors?.after ?? undefined;
      if (page.events.length < PAGE_SIZE || !next || next === after) {
        break;
      }
      after = next;
    }

    let lastFullyProcessedAt: string | null = null;
    let sawFailure = false;

    for (const event of events) {
      resultBase.processed += 1;
      try {
        const outcome = await recordPaymentEvent(context, client, event, options, caches);
        if (outcome === 'allocated') {
          resultBase.recorded += 1;
          resultBase.allocated += 1;
        } else if (outcome === 'unmatched') {
          resultBase.recorded += 1;
          resultBase.unmatched += 1;
        } else {
          resultBase.skipped += 1;
        }
        if (!sawFailure) {
          lastFullyProcessedAt = event.created_at;
        }
      } catch (error) {
        sawFailure = true;
        resultBase.failed += 1;
        const externalId = event.links?.payment ?? event.id;
        if (failures.length < MAX_REPORTED_FAILURES) {
          failures.push({ externalId, reason: toErrorMessage(error) });
        }
        context.logger.error('GoCardless payment sync failed', {
          eventId: event.id,
          paymentId: externalId,
          error: toErrorMessage(error),
        });
      }
    }

    // Advance the checkpoint only across the contiguous, fully processed
    // prefix; failed or unprocessed events are retried next run (payment
    // creation is idempotent via mapping + externalRef dedupe).
    if (lastFullyProcessedAt !== null && Date.parse(lastFullyProcessedAt) > Date.parse(createdAtGte)) {
      try {
        await context.state.set<GoCardlessPaymentSyncState>(SYNC_STATE_KEY, {
          lastEventCreatedAt: lastFullyProcessedAt,
        });
        resultBase.checkpointUpdated = true;
      } catch (stateError) {
        context.logger.warn('Could not persist GoCardless payment sync checkpoint.', {
          key: SYNC_STATE_KEY,
          error: toErrorMessage(stateError),
        });
      }
    }

    return {
      ...resultBase,
      completedAt: new Date().toISOString(),
      success: resultBase.failed === 0,
      message:
        resultBase.failed === 0
          ? `Recorded ${resultBase.recorded} GoCardless payment(s) (${resultBase.allocated} allocated to invoices).`
          : `Recorded GoCardless payments with ${resultBase.failed} failure(s).`,
    };
  } catch (error) {
    const message = toErrorMessage(error);
    context.logger.error('GoCardless payment sync run failed', { error: message });
    return {
      ...resultBase,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    };
  }
};

async function recordPaymentEvent(
  context: IntegrationContext<GoCardlessIntegrationConfig>,
  client: GoCardlessClient,
  event: GoCardlessEvent,
  options: RecordOptions,
  caches: RunCaches
): Promise<'allocated' | 'unmatched' | 'skipped'> {
  const paymentId = trimToUndefined(event.links?.payment);
  if (!paymentId) {
    return 'skipped';
  }

  const existing = await context.mappings.findByExternal({
    system: SYSTEM,
    entity: ENTITY_PAYMENT,
    externalId: paymentId,
  });
  if (existing?.localId) {
    return 'skipped';
  }

  const payment = caches.payments.get(paymentId) ?? (await client.getPayment(paymentId));
  // The event says the payment was collected; skip it if it failed late or
  // was charged back before this run saw it.
  const status = (payment.status ?? '').toLowerCase();
  if (!COLLECTED_STATUSES.has(status)) {
    return 'skipped';
  }

  const amount = minorUnitsToDecimalString(payment.amount);
  const currency = trimToUndefined(payment.currency)?.toUpperCase();
  if (!currency) {
    throw new Error(`GoCardless payment ${payment.id} has no currency.`);
  }
  const paymentDate = toDateOnly(payment.charge_date ?? undefined) ?? toDateOnly(event.created_at);
  if (!paymentDate) {
    throw new Error(`GoCardless payment ${payment.id} has no valid charge date.`);
  }

  let allocatedDocumentId: string | undefined;
  if (options.matchInvoiceNumbers) {
    const candidates = extractInvoiceNumberCandidates([
      payment.reference,
      payment.description,
      ...Object.values(payment.metadata ?? {}),
    ]);
    allocatedDocumentId = await findUnambiguousInvoice(context, candidates, currency);
  }

  if (!allocatedDocumentId && !options.recordUnmatched) {
    return 'skipped';
  }

  const payer = await lookupPayer(context, client, payment, caches);

  const created = await context.payments.create({
    paymentDate,
    amount,
    currency,
    direction: 'INCOMING',
    reference: `GoCardless payment ${payment.id}`,
    notes: buildPaymentNotes(payment, payer, currency),
    externalRef: `gocardless:payment:${payment.id}`,
    allocations: allocatedDocumentId ? [{ documentId: allocatedDocumentId, amount }] : undefined,
  });

  if (created.allocationError) {
    context.logger.warn('GoCardless payment recorded but allocation failed; payment left unmatched.', {
      paymentId: payment.id,
      invoiceLeafPaymentId: created.paymentId,
      allocationError: created.allocationError,
    });
  }

  await context.mappings.upsert({
    system: SYSTEM,
    entity: ENTITY_PAYMENT,
    localId: created.paymentId,
    externalId: payment.id,
    metadata: {
      eventId: event.id,
      allocatedDocumentId: allocatedDocumentId ?? null,
      amount,
      currency,
      status,
      chargeDate: payment.charge_date ?? null,
      duplicate: created.duplicate,
      allocationError: created.allocationError ?? null,
    },
  });

  return allocatedDocumentId && !created.allocationError ? 'allocated' : 'unmatched';
}

/**
 * Resolve the paying customer via the payment's mandate. Payer details are
 * informational, so a failed lookup is logged and the payment is recorded
 * without them.
 */
async function lookupPayer(
  context: IntegrationContext<GoCardlessIntegrationConfig>,
  client: GoCardlessClient,
  payment: GoCardlessPayment,
  caches: RunCaches
): Promise<GoCardlessCustomer | null> {
  const mandateId = trimToUndefined(payment.links?.mandate);
  if (!mandateId) {
    return null;
  }
  if (caches.payers.has(mandateId)) {
    return caches.payers.get(mandateId) ?? null;
  }
  let payer: GoCardlessCustomer | null = null;
  try {
    const mandate = await client.getMandate(mandateId);
    const customerId = trimToUndefined(mandate.links?.customer);
    if (customerId) {
      payer = await client.getCustomer(customerId);
    }
  } catch (error) {
    context.logger.warn('Could not load the GoCardless customer for a payment; recording it without payer details.', {
      paymentId: payment.id,
      mandateId,
      error: toErrorMessage(error),
    });
  }
  caches.payers.set(mandateId, payer);
  return payer;
}

function payerLabel(payer: GoCardlessCustomer | null): string | undefined {
  if (!payer) {
    return undefined;
  }
  const name =
    trimToUndefined(payer.company_name ?? undefined) ??
    trimToUndefined(
      [trimToUndefined(payer.given_name ?? undefined), trimToUndefined(payer.family_name ?? undefined)]
        .filter((part) => part !== undefined)
        .join(' ')
    );
  const email = trimToUndefined(payer.email ?? undefined);
  if (name && email) return `${name} (${email})`;
  return name ?? email;
}

function buildPaymentNotes(
  payment: GoCardlessPayment,
  payer: GoCardlessCustomer | null,
  currency: string
): string {
  const parts: string[] = [];
  const payerText = payerLabel(payer);
  if (payerText) {
    parts.push(`Payer: ${payerText}`);
  }
  const reference = trimToUndefined(payment.reference ?? undefined);
  if (reference) {
    parts.push(`Reference: ${reference}`);
  }
  const description = trimToUndefined(payment.description ?? undefined);
  if (description) {
    parts.push(`Description: ${description}`);
  }
  for (const [key, value] of Object.entries(payment.metadata ?? {})) {
    const text = trimToUndefined(value);
    if (text) {
      parts.push(`${key}: ${text}`);
    }
  }
  const scheme = trimToUndefined(payment.scheme ?? undefined);
  parts.push(scheme ? `Method: GoCardless (${scheme})` : 'Method: GoCardless');
  if (typeof payment.amount_refunded === 'number' && payment.amount_refunded > 0) {
    parts.push(
      `Refunded in GoCardless: ${minorUnitsToDecimalString(payment.amount_refunded)} ${currency} (not deducted here)`
    );
  }
  return parts.join('\n');
}
