import { and, count, eq } from 'drizzle-orm';
import { runs, type RunPayload } from '@/db/verify-schema';
import { VERIFY, type Manifest } from '@/lib/contract';
import { ApiError } from '../api/errors';
import type { Db } from '../ledger';
import { firstSlice } from './queue';
import { available, lockWallet } from './wallet';

/** Runs an account may have waiting or running. */
export const OPEN_RUNS = 10;

/** Refuses what an account can't pay the first slice of. */
export async function requireQuota(
  accountId: string,
  manifest: Manifest,
  database: Db,
  entrypoint: string = VERIFY,
): Promise<void> {
  const now = new Date();
  const [open] = await database
    .select({ n: count() })
    .from(runs)
    .where(and(eq(runs.accountId, accountId), eq(runs.status, 'running')));
  if (open.n >= OPEN_RUNS) {
    throw new ApiError(429, 'too_many_runs', `at most ${OPEN_RUNS} of your submissions can wait or run at once`);
  }
  const left = await database.transaction(async (tx) => available(await lockWallet(tx, accountId, now)));
  const payload: RunPayload = { manifest, params: {}, inputs: {}, resources: {} };
  if (left < firstSlice({ entrypoint, payload })) {
    throw new ApiError(402, 'quota_exhausted', 'your verification quota is used up; it refills over time');
  }
}
