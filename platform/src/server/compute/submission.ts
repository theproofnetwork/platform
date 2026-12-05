import { eq } from 'drizzle-orm';
import { submissions, type Challenge, type Submission } from '@/db/schema';
import type { RunPayload } from '@/db/verify-schema';
import type { Manifest } from '@/lib/contract';
import { exportKey } from '@/lib/exports';
import type { Executor, Tx } from '../ledger';
import { snapshotKey } from '../snapshots/key';
import { requireSubmissionMethod } from '../submission-methods';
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
  options: { attempt?: number; legacyUpload?: boolean } = {},
): Promise<void> {
  const upload = submission.exportBytes !== null;
  const { entrypoint } = requireSubmissionMethod(
    manifest,
    upload ? 'upload' : 'repository',
    submission.method ?? undefined,
  );
  const entry = manifest.entrypoints[entrypoint];
  if (!upload && !submission.bundleSha256) throw new Error('a run needs the submission');
  const given: RunPayload['inputs'] = {
    ...challengeInput(challenge),
    ...(await checkedInputs(tx, challenge.id, submission.verifierId, manifest)),
    ...(submission.bundleSha256 && !upload
      ? {
          submission: {
            key: snapshotKey(submission.bundleSha256),
            sha256: submission.bundleSha256,
            tree: submission.sha256,
          },
        }
      : {
          export: {
            key: exportKey(submission.accountId, submission.sha256, options.legacyUpload),
            sha256: submission.sha256,
          },
        }),
  };
  const payload: RunPayload = {
    manifest,
    params: {
      challenge: describeChallenge(challenge),
      ...(upload
        ? {
            export: {
              sha256: submission.sha256,
              bytes: submission.exportBytes,
              ...(submission.method ? { params: submission.params } : {}),
            },
          }
        : { submission: { commit: submission.commit, sha256: submission.sha256, params: submission.params } }),
    },
    inputs: Object.fromEntries(Object.entries(given).filter(([name]) => entry.inputs.includes(name))),
    resources: {},
    reuses: await reusedArchives(tx, submission.verifierId),
  };
  await reserveSlice(tx, submission.accountId, manifest, entrypoint);
  await startRun(
    tx,
    { accountId: submission.accountId, subject: subjectOf(submission.id, options.attempt), entrypoint, payload },
    new Date(),
  );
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
