import type { RunPayload } from '@/db/verify-schema';
import { VERIFY, type Manifest } from '@/lib/contract';
import { ApiError } from '../api/errors';
import type { Db } from '../ledger';
import { firstSlice } from './queue';
import { available, lockWallet } from './wallet';

/** Refuses what an account can't pay the first slice of. */
export async function requireQuota(
  accountId: string,
  manifest: Manifest,
  database: Db,
  entrypoint: string = VERIFY,
): Promise<void> {
  const now = new Date();
  const left = await database.transaction(async (tx) => available(await lockWallet(tx, accountId, now)));
  const payload: RunPayload = { manifest, params: {}, inputs: {}, resources: {} };
  if (left < firstSlice({ entrypoint, payload })) {
    throw new ApiError(402, 'quota_exhausted', 'your verification quota is used up; it refills over time');
  }
}
