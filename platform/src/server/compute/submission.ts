import { eq } from 'drizzle-orm';
import { submissions, type Challenge, type Submission } from '@/db/schema';
import type { RunPayload } from '@/db/verify-schema';
import { VERIFY, VERIFY_EXPORT, type Manifest } from '@/lib/contract';
import { exportKey } from '@/lib/exports';
import type { Executor, Tx } from '../ledger';
import { snapshotKey } from '../snapshots/key';
import { reusedArchives } from './archive';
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
  if (submission.exportBytes !== null) return runExport(tx, submission, challenge, manifest, attempt);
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
    reuses: await reusedArchives(tx, submission.verifierId),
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

/**
 * The run of an uploaded export (issue #33): the verifier's `verify_export`, on the file as uploaded and
 * what its check made of the challenge. No snapshot, and nothing of the submitter's runs.
 */
async function runExport(
  tx: Tx,
  submission: Submission,
  challenge: Challenge,
  manifest: Manifest,
  attempt: number,
): Promise<void> {
  const entry = manifest.entrypoints[VERIFY_EXPORT];
  if (!entry || submission.exportBytes === null) throw new Error('a run of an export needs verify_export and the file');
  const given: RunPayload['inputs'] = {
    ...challengeInput(challenge),
    export: { key: exportKey(submission.accountId, submission.sha256), sha256: submission.sha256 },
    ...(await checkedInputs(tx, challenge.id, submission.verifierId, manifest)),
  };
  const payload: RunPayload = {
    manifest,
    params: {
      challenge: describeChallenge(challenge),
      export: { sha256: submission.sha256, bytes: submission.exportBytes },
    },
    // Only what it reads.
    inputs: Object.fromEntries(Object.entries(given).filter(([name]) => entry.inputs.includes(name))),
    resources: {},
    reuses: await reusedArchives(tx, submission.verifierId),
  };
  const run = {
    accountId: submission.accountId,
    subject: subjectOf(submission.id, attempt),
    entrypoint: VERIFY_EXPORT,
    payload,
  };
  await reserveSlice(tx, submission.accountId, manifest, VERIFY_EXPORT);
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
