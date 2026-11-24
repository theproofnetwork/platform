import { eq } from 'drizzle-orm';
import { submissions, type Challenge, type Submission } from '@/db/schema';
import type { RunPayload } from '@/db/verify-schema';
import { VERIFY, type Manifest } from '@/lib/contract';
import type { Executor } from '../ledger';
import { snapshotKey } from '../snapshots/key';
import { checkedInputs } from './challenge';
import { startRun } from './queue';

/** Starts the run of a submission, in the transaction that creates it. */
export async function runSubmission(
  tx: Executor,
  submission: Submission,
  challenge: Challenge,
  manifest: Manifest,
): Promise<void> {
  if (!challenge.bundleSha256 || !submission.bundleSha256) throw new Error('a run needs both snapshots');
  const payload: RunPayload = {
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
      ...(await checkedInputs(tx, challenge.id, submission.verifierId, manifest)),
    },
    resources: {},
  };
  const run = { accountId: submission.accountId, subject: subjectOf(submission.id), entrypoint: VERIFY, payload };
  await startRun(tx, run, submission.createdAt);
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
