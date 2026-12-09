import type { IntegrationContext } from '@invoiceleaf/integration-sdk';
import { toBoundedInt, toErrorMessage, trimToUndefined } from '@invoiceleaf/integration-sdk';
import type { ImportRunResult, QontoIntegrationConfig, QontoSyncState } from '../types.js';
import type { UpdatedWindowQuery } from './client.js';

/** Small pages keep the checkpoint moving when a run stops early. */
export const PAGE_SIZE = 25;
/** Files downloaded per run; later runs continue from the checkpoint. */
export const MAX_FILES_PER_RUN = 50;
export const DEFAULT_LOOKBACK_DAYS = 90;
const MAX_LOOKBACK_DAYS = 365;
const MAX_REPORTED_FAILURES = 25;
const DAY_MS = 24 * 60 * 60 * 1000;

export type RunCounters = Omit<ImportRunResult, 'success' | 'message' | 'error'>;

export interface UpdatedRecord {
  id: string;
  updated_at: string;
}

export interface WindowPage<T> {
  records: T[];
  nextPage: number | null;
}

export function createRunCounters(): RunCounters {
  const startedAt = new Date().toISOString();
  return {
    startedAt,
    completedAt: startedAt,
    processed: 0,
    imported: 0,
    duplicates: 0,
    unsupported: 0,
    skipped: 0,
    failed: 0,
    failures: [],
    checkpointUpdated: false,
    limitReached: false,
  };
}

export function recordFailure(counters: RunCounters, externalId: string, error: unknown): void {
  counters.failed += 1;
  if (counters.failures.length < MAX_REPORTED_FAILURES) {
    counters.failures.push({ externalId, reason: toErrorMessage(error) });
  }
}

/** Start of the window used until the first checkpoint is stored. */
export function initialUpdatedAtFrom(lookbackDays: number | undefined): string {
  const days = toBoundedInt(lookbackDays, DEFAULT_LOOKBACK_DAYS, 1, MAX_LOOKBACK_DAYS);
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

/**
 * Walk records updated since the stored checkpoint, oldest update first.
 *
 * After every page whose records were all processed, the checkpoint moves to
 * the newest `updated_at` on that page and the listing restarts at page 1
 * from there. Re-reading from the checkpoint instead of following page
 * numbers keeps the walk correct when records change while it runs. A page
 * with a failed record ends the walk without moving the checkpoint, so the
 * next run retries it; files imported in the meantime are skipped through
 * their mapping. Reaching the per-run file limit ends the walk the same way.
 */
export async function syncUpdatedWindow<T extends UpdatedRecord>(
  context: IntegrationContext<QontoIntegrationConfig>,
  counters: RunCounters,
  options: {
    stateKey: string;
    fallbackUpdatedAtFrom: string;
    updatedAtTo: string;
    fetchPage: (query: UpdatedWindowQuery) => Promise<WindowPage<T>>;
    /** Returns false when the record could not be processed completely. */
    processRecord: (record: T) => Promise<boolean>;
  }
): Promise<void> {
  let cursor = await readCheckpoint(context, options.stateKey, options.fallbackUpdatedAtFrom);
  let page = 1;
  const seen = new Set<string>();

  for (;;) {
    if (fileLimitReached(counters)) {
      return;
    }

    const listing = await options.fetchPage({
      updatedAtFrom: cursor,
      updatedAtTo: options.updatedAtTo,
      page,
      perPage: PAGE_SIZE,
    });

    let pageComplete = true;
    for (const record of listing.records) {
      // The record at the checkpoint comes back after each restart.
      if (seen.has(record.id)) {
        continue;
      }
      if (fileLimitReached(counters)) {
        return;
      }
      seen.add(record.id);
      counters.processed += 1;
      if (!(await options.processRecord(record))) {
        pageComplete = false;
      }
    }
    if (!pageComplete) {
      return;
    }

    const newest = newestUpdatedAt(listing.records);
    const advanced = newest !== undefined && Date.parse(newest) > Date.parse(cursor);
    if (advanced) {
      cursor = newest;
      if (await saveCheckpoint(context, options.stateKey, cursor)) {
        counters.checkpointUpdated = true;
      }
    }
    if (!listing.nextPage) {
      return;
    }
    // Without progress (a whole page sharing one timestamp) follow the page number instead.
    page = advanced ? 1 : listing.nextPage;
  }
}

function fileLimitReached(counters: RunCounters): boolean {
  if (counters.imported + counters.failed >= MAX_FILES_PER_RUN) {
    counters.limitReached = true;
  }
  return counters.limitReached;
}

function newestUpdatedAt(records: UpdatedRecord[]): string | undefined {
  let newest: string | undefined;
  for (const record of records) {
    if (!Number.isFinite(Date.parse(record.updated_at))) {
      continue;
    }
    if (newest === undefined || Date.parse(record.updated_at) > Date.parse(newest)) {
      newest = record.updated_at;
    }
  }
  return newest;
}

async function readCheckpoint(
  context: IntegrationContext<QontoIntegrationConfig>,
  key: string,
  fallback: string
): Promise<string> {
  try {
    const state = await context.state.get<QontoSyncState>(key);
    const value = trimToUndefined(state?.updatedAtFrom);
    if (value && Number.isFinite(Date.parse(value))) {
      return value;
    }
  } catch (stateError) {
    context.logger.warn('Could not read the Qonto sync checkpoint; using the initial lookback window.', {
      key,
      error: toErrorMessage(stateError),
    });
  }
  return fallback;
}

async function saveCheckpoint(
  context: IntegrationContext<QontoIntegrationConfig>,
  key: string,
  updatedAtFrom: string
): Promise<boolean> {
  try {
    await context.state.set<QontoSyncState>(key, { updatedAtFrom });
    return true;
  } catch (stateError) {
    context.logger.warn('Could not persist the Qonto sync checkpoint.', {
      key,
      error: toErrorMessage(stateError),
    });
    return false;
  }
}
