/** A verifier that nothing runs, and verdicts made up for it: for the seed and for tests. */
import { and, eq, inArray, like, or } from 'drizzle-orm';
import { jobs, outbox, runs } from '@/db/verify-schema';
import { Manifest } from '@/lib/contract';
import { Parameters } from '@/lib/contract/parameters';
import { subjectOf } from '@/server/compute/submission';
import { processOutbox } from '@/server/compute/outbox';
import type { Db } from '@/server/ledger';
import { copySubmission } from '@/server/submissions';
import { MemoryAlarms } from '@/server/verification/alarms';

/** The fields of the Lean verifier. */
export const LEAN: Parameters = Parameters.parse({
  challenge: {
    fields: {
      module: { type: 'string', label: 'Module', format: 'lean_module' },
      theorem: { type: 'string', label: 'Theorem', format: 'lean_name' },
    },
  },
  submission: { fields: { module: { type: 'string', label: 'Module', format: 'lean_module' } } },
});

const SMALL = { cpus: 1, memoryMb: 128, diskMb: 16 };

export const STAND_IN_IMAGE = `ghcr.io/example/stand-in@sha256:${'d'.repeat(64)}`;

export const standIn: Manifest = Manifest.parse({
  version: 1,
  name: 'stand_in',
  parameters: LEAN,
  groups: { check: { min: SMALL, default: SMALL } },
  entrypoints: {
    verify: {
      inputs: ['challenge', 'submission'],
      steps: [
        {
          name: 'judge',
          group: 'check',
          image: STAND_IN_IMAGE,
          command: ['x'],
          inputs: ['job.challenge', 'job.submission'],
          limits: { pids: 10 },
          check: true,
        },
      ],
    },
  },
});

/** The stand-in that also judges uploaded exports (`verify_export`, issue #33), as the Lean verifier does. */
export const standInWithExports: Manifest = Manifest.parse({
  ...standIn,
  entrypoints: {
    ...standIn.entrypoints,
    verify_export: {
      inputs: ['challenge', 'export'],
      steps: [
        {
          name: 'judge',
          group: 'check',
          image: STAND_IN_IMAGE,
          command: ['x'],
          inputs: ['job.challenge', 'job.export'],
          limits: { pids: 10 },
          check: true,
        },
      ],
    },
  },
});

/** The stand-in with a check of challenges first (`check_challenge`), as a verifier may have (issue #72). */
export const standInChecking: Manifest = Manifest.parse({
  ...standIn,
  entrypoints: {
    ...standIn.entrypoints,
    check_challenge: {
      inputs: ['challenge'],
      steps: [
        {
          name: 'look',
          group: 'check',
          image: STAND_IN_IMAGE,
          command: ['x'],
          inputs: ['job.challenge'],
          limits: { pids: 10 },
        },
      ],
      evidence: [],
      results: {},
    },
  },
});

export interface MadeUp {
  verdict: 'passed' | 'rejected' | 'couldnt_finish';
  reason: string;
  /** What it says beside the reason, such as the end of a failed step's log (#313). */
  message?: string;
}

/**
 * Ends the run of a submission as if a node had reported it. One still being
 * copied is copied first, as the minute's `finishSnapshots` would.
 */
export async function decide(db: Db, submissionId: string, { verdict, reason, message = '' }: MadeUp): Promise<void> {
  await copySubmission(submissionId, db);
  const now = new Date();
  const [run] = await db
    .update(runs)
    .set({ status: 'done', result: { outcome: 'ran', verdict, reason, message }, endedAt: now })
    .where(
      and(
        or(eq(runs.subject, subjectOf(submissionId)), like(runs.subject, `${subjectOf(submissionId)}:%`)),
        eq(runs.status, 'running'),
      ),
    )
    .returning();
  if (!run) throw new Error('the submission has no run');
  // As if a node had done its job: none is left in the queue (the operators' dashboard shows it).
  await db
    .update(jobs)
    .set({ status: 'done', endedAt: now })
    .where(and(eq(jobs.runId, run.id), inArray(jobs.status, ['queued', 'leased'])));
  await db.insert(outbox).values({ kind: 'run.done', runId: run.id, createdAt: now });
  await processOutbox(db, new MemoryAlarms());
}

/** Ends the check of a challenge as if a node had reported it, and acts on it as the outbox would. */
export async function decideCheck(
  db: Db,
  pair: { challengeId: string; verifierId: string },
  { verdict, reason }: MadeUp,
): Promise<void> {
  const now = new Date();
  const [run] = await db
    .update(runs)
    .set({ status: 'done', result: { outcome: 'ran', verdict, reason, message: reason }, endedAt: now })
    .where(and(like(runs.subject, `challenge:${pair.challengeId}:${pair.verifierId}:%`), eq(runs.status, 'running')))
    .returning();
  if (!run) throw new Error('the challenge has no check running');
  // The same: no node leases its jobs, which have nothing to read (#127).
  await db
    .update(jobs)
    .set({ status: 'done', endedAt: now })
    .where(and(eq(jobs.runId, run.id), inArray(jobs.status, ['queued', 'leased'])));
  await db.insert(outbox).values({ kind: 'run.done', runId: run.id, createdAt: now });
  await processOutbox(db, new MemoryAlarms());
}
