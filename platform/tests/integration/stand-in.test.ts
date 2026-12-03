/** The seed's stand-in verdicts (`scripts/stand-in.ts`) and the queue's guard for runs that ended (#127). */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { jobs, runs } from '@/db/verify-schema';
import type { SubmissionLocator } from '@/lib/locators';
import { lease } from '@/server/compute/queue';
import { createMarket } from '@/server/engine';
import { copySubmission, createSubmission } from '@/server/submissions';
import { registerNode } from '@/verify-worker/app';
import { decide } from '../../scripts/stand-in';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

const nodeId = 'compute-1';
let marketId: string;
let accountId: string;

beforeEach(async () => {
  await resetDatabase();
  const verifier = await makeVerifier();
  const challenge = await makeChallenge('collatz', verifier.id);
  const creator = await makeTrader('creator');
  accountId = (await makeTrader('prover')).id;
  const market = await createMarket({
    challengeId: challenge.id,
    verifierId: verifier.id,
    creatorId: creator.id,
    dueAt: new Date(Date.now() + 30 * 86_400_000),
  });
  marketId = market.marketId;
  const capacity = { cpus: 2, memoryMb: 7000, diskMb: 20_000 };
  await registerNode(db, nodeId, new Date(Date.now() + 1e8), capacity);
});
afterAll(closePool);

const locator = (n: number): SubmissionLocator => ({
  git: { repoUrl: 'https://github.com/example/solution', commit: String(n).padStart(40, '0') },
  params: { module: 'Solution' },
});
/** Copied now, as the minute's `finishSnapshots` would: a submission is stored being copied (issue #144). */
const submit = async (n: number) => {
  const made = await createSubmission({ marketId, accountId, locator: locator(n) });
  return { ...made, submission: await copySubmission(made.submission.id) };
};
const jobsOf = async (submissionId: string) =>
  db
    .select({ status: jobs.status })
    .from(jobs)
    .innerJoin(runs, eq(runs.id, jobs.runId))
    .where(eq(runs.subject, `submission:${submissionId}`));

describe('the stand-in', () => {
  it('#127: ends the jobs of a run it decides, which no node leases then', async () => {
    const { submission } = await submit(1);
    expect(await jobsOf(submission.id)).toEqual([{ status: 'queued' }]);
    await decide(db, submission.id, { verdict: 'rejected', reason: 'sorry' });
    expect(await jobsOf(submission.id)).toEqual([{ status: 'done' }]);
    expect(await lease(db, nodeId)).toBeNull();
  });
});

describe('leasing', () => {
  it.each(['done', 'stalled'] as const)(
    '#127: never leases a job whose run is %s, and cancels it so no machine is started for it',
    async (status) => {
      const { submission } = await submit(1);
      const { submission: other } = await submit(2);
      // Ended without its jobs, as the seed's stand-in used to.
      await db
        .update(runs)
        .set({ status, endedAt: new Date() })
        .where(eq(runs.subject, `submission:${submission.id}`));
      const leased = await lease(db, nodeId);
      expect(leased?.run.subject).toBe(`submission:${other.id}`);
      expect(await jobsOf(submission.id)).toEqual([{ status: 'cancelled' }]);
      expect(await lease(db, nodeId)).toBeNull();
    },
  );
});
