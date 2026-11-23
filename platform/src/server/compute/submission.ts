import { eq } from 'drizzle-orm';
import { submissions, type Challenge, type Submission } from '@/db/schema';
import type { Manifest } from '@/lib/contract';
import { ApiError } from '../api/errors';
import type { Db, Executor } from '../ledger';
import { snapshotKey } from '../snapshots/store';
import { enqueue, PRICE_PER_HOUR_MICRO, SLICE_MS } from './queue';
import { available, lockWallet, priceOf } from './wallet';

/** What a job's payload holds. Inputs are keys in the snapshot store. */
export interface JobPayload {
  manifest: Manifest;
  params: Record<string, unknown>;
  inputs: Record<string, { key: string; sha256: string }>;
}

/** The inputs a manifest may ask for. */
export const JOB_INPUTS = ['challenge', 'submission'] as const;

/** Refuses a submission whose account can't pay for the first slice of its run. */
export async function requireQuota(accountId: string, database: Db): Promise<void> {
  const now = new Date();
  const left = await database.transaction(async (tx) => available(await lockWallet(tx, accountId, now)));
  if (left < priceOf(SLICE_MS, PRICE_PER_HOUR_MICRO)) {
    throw new ApiError(402, 'quota_exhausted', 'your verification quota is used up; it refills over time');
  }
}

/** Queues the run of a submission, in the transaction that creates it. */
export async function enqueueSubmission(
  tx: Executor,
  submission: Submission,
  challenge: Challenge,
  manifest: Manifest,
): Promise<void> {
  if (!challenge.bundleSha256 || !submission.bundleSha256) throw new Error('a run needs both snapshots');
  const payload: JobPayload = {
    manifest,
    params: {
      challenge: {
        commit: challenge.commit,
        sha256: challenge.sha256,
        module: challenge.module,
        theorem: challenge.theorem,
      },
      submission: { commit: submission.commit, sha256: submission.sha256, module: submission.module },
    },
    inputs: {
      challenge: { key: snapshotKey(challenge.bundleSha256), sha256: challenge.bundleSha256 },
      submission: { key: snapshotKey(submission.bundleSha256), sha256: submission.bundleSha256 },
    },
  };
  await enqueue(
    tx,
    {
      accountId: submission.accountId,
      subject: subjectOf(submission.id),
      payload,
      pricePerHourMicro: PRICE_PER_HOUR_MICRO,
    },
    submission.createdAt,
  );
}

export function subjectOf(submissionId: string): string {
  return `submission:${submissionId}`;
}

export function submissionOf(subject: string): string | null {
  return /^submission:([0-9a-f-]{36})$/.exec(subject)?.[1] ?? null;
}

export async function findSubmission(id: string, database: Executor): Promise<Submission | undefined> {
  const [row] = await database.select().from(submissions).where(eq(submissions.id, id));
  return row;
}
