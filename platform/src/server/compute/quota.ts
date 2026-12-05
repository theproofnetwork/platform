import { and, count, eq } from 'drizzle-orm';
import { accounts } from '@/db/schema';
import { jobs, runs, type RunPayload } from '@/db/verify-schema';
import { VERIFY, type Manifest } from '@/lib/contract';
import { ApiError } from '../api/errors';
import type { Db, Executor, Tx } from '../ledger';
import { budgetEnds, firstSlice, SLICE_MS } from './queue';
import { available, lockWallet, priceOf } from './wallet';

/** Runs an account may have waiting or running, unless its `accounts.max_open_runs` says otherwise (#249). */
export const OPEN_RUNS = 10;

/** An account's limit: `null` for none. One that isn't there (in tests) has the default. */
export async function openRunsLimit(accountId: string, database: Executor): Promise<number | null> {
  const [row] = await database.select({ max: accounts.maxOpenRuns }).from(accounts).where(eq(accounts.id, accountId));
  return row ? row.max : OPEN_RUNS;
}

/** Refuses a run beyond the account's limit. `soon`: those that are about to start. */
export async function requireRoom(accountId: string, database: Executor, soon = 0): Promise<void> {
  const max = await openRunsLimit(accountId, database);
  if (max === null) return;
  const [open] = await database
    .select({ n: count() })
    .from(runs)
    .where(and(eq(runs.accountId, accountId), eq(runs.status, 'running')));
  if (open.n + soon >= max) {
    throw new ApiError(429, 'too_many_runs', `at most ${max} of your submissions can wait or run at once`);
  }
}

/** Refuses what the platform's budget of the month isn't for any more. What was accepted before runs. */
export async function requireBudget(accountId: string, database: Executor, now: Date): Promise<void> {
  if (await budgetEnds(database, accountId, now)) {
    throw new ApiError(503, 'budget_exhausted', 'this month’s budget for free verification is used up');
  }
}

/** Refuses what an account can't pay the first slice of. */
export async function requireQuota(
  accountId: string,
  manifest: Manifest,
  database: Db,
  entrypoint: string = VERIFY,
): Promise<void> {
  const now = new Date();
  await requireRoom(accountId, database);
  await requireBudget(accountId, database, now);
  const left = await database.transaction(async (tx) => available(await lockWallet(tx, accountId, now)));
  const payload: RunPayload = { manifest, params: {}, inputs: {}, resources: {} };
  if (left < firstSlice({ entrypoint, payload })) {
    throw new ApiError(402, 'quota_exhausted', 'your verification quota is used up; it refills over time');
  }
}

/**
 * Makes sure, in the transaction that starts a run, that its account can pay
 * the first slice of it and of everything of it that waits already.
 */
export async function reserveSlice(
  tx: Tx,
  accountId: string,
  manifest: Manifest,
  entrypoint: string,
  now: Date = new Date(),
): Promise<void> {
  const left = available(await lockWallet(tx, accountId, now));
  // Under the lock, so that many at once count each other.
  await requireRoom(accountId, tx);
  const waiting = await tx
    .select({ price: jobs.pricePerHourMicro })
    .from(jobs)
    .where(and(eq(jobs.accountId, accountId), eq(jobs.status, 'queued')));
  const promised = waiting.reduce((sum, j) => sum + priceOf(SLICE_MS, j.price), 0n);
  const payload: RunPayload = { manifest, params: {}, inputs: {}, resources: {} };
  if (left < promised + firstSlice({ entrypoint, payload })) {
    throw new ApiError(402, 'quota_exhausted', 'your verification quota is used up; it refills over time');
  }
}
