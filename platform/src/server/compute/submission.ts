import { eq } from 'drizzle-orm';
import { submissions, type Challenge, type Submission } from '@/db/schema';
import type { RunPayload } from '@/db/verify-schema';
import { VERIFY, type Manifest } from '@/lib/contract';
import type { Executor, Tx } from '../ledger';
import { snapshotKey } from '../snapshots/key';
import { challengeInput, checkedInputs, describeChallenge } from './challenge';
import { reserveSlice } from './quota';
import { startRun } from './queue';

/** Starts the run of a submission, in the transaction that creates it. */
export async function runSubmission(
  tx: Tx,
  submission: Submission,
  challenge: Challenge,
  manifest: Manifest,
  /** 0 for its first run; an operator's retry of a stalled one is the next (issue #109). */
  attempt = 0,
): Promise<void> {
  if (!submission.bundleSha256) throw new Error('a run needs the submission');
  const payload: RunPayload = {
    manifest,
    params: {
      challenge: describeChallenge(challenge),
      submission: { commit: submission.commit, sha256: submission.sha256, params: submission.params },
    },
    inputs: {
      ...challengeInput(challenge),
      submission: {
        key: snapshotKey(submission.bundleSha256),
        sha256: submission.bundleSha256,
        tree: submission.sha256,
      },
      ...(await checkedInputs(tx, challenge.id, submission.verifierId, manifest)),
    },
    resources: {},
  };
  const run = {
    accountId: submission.accountId,
    subject: subjectOf(submission.id, attempt),
    entrypoint: VERIFY,
    payload,
  };
  await reserveSlice(tx, submission.accountId, manifest, VERIFY);
  await startRun(tx, run, new Date());
}

/** A run's subject: one run per subject. An operator's retry (issue #109) is `submission:<id>:<attempt>`. */
export function subjectOf(submissionId: string, attempt = 0): string {
  return attempt === 0 ? `submission:${submissionId}` : `submission:${submissionId}:${attempt}`;
}

export function submissionOf(subject: string): string | null {
  return /^submission:([0-9a-f-]{36})(?::[1-9][0-9]*)?$/.exec(subject)?.[1] ?? null;
}

export async function findSubmission(id: string, database: Executor): Promise<Submission | undefined> {
  const [row] = await database.select().from(submissions).where(eq(submissions.id, id));
  return row;
}
