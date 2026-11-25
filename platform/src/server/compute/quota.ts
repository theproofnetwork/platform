import { and, count, eq } from 'drizzle-orm';
import { jobs, runs, type RunPayload } from '@/db/verify-schema';
import { VERIFY, type Manifest } from '@/lib/contract';
import { ApiError } from '../api/errors';
import type { Db, Executor, Tx } from '../ledger';
import { budgetEnds, firstSlice, SLICE_MS } from './queue';
import { available, lockWallet, priceOf } from './wallet';

/** Runs an account may have waiting or running. */
export const OPEN_RUNS = 10;

/** Refuses a run beyond the limit. `soon`: those that are about to start. */
export async function requireRoom(accountId: string, database: Executor, soon = 0): Promise<void> {
  const [open] = await database
    .select({ n: count() })
    .from(runs)
    .where(and(eq(runs.accountId, accountId), eq(runs.status, 'running')));
  if (open.n + soon >= OPEN_RUNS) {
    throw new ApiError(429, 'too_many_runs', `at most ${OPEN_RUNS} of your submissions can wait or run at once`);
  }
}

/** Refuses what would only wait, because the platform's budget of the month is used up. */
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
  await requireBudget(accountId, tx, now);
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
