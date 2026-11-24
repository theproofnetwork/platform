import { and, asc, count, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { challenges, markets, submissions, verifiers, type Submission } from '@/db/schema';
import { checkValues, parametersOf } from '@/lib/contract/parameters';
import { canonical, SubmissionLocator } from '@/lib/locators';
import { ApiError } from './api/errors';
import { requireQuota } from './compute/quota';
import { runSubmission } from './compute/submission';
import { wakeMachines } from './compute/wake';
import { EngineError } from './errors';
import * as events from './events';
import type { Db } from './ledger';
import { snapshot } from './snapshots';
import type { Alarms } from './verification/alarms';
import { InvalidJobError, jobOf, parseJob } from './verification/job';
import { afterVerdict } from './verification/outcome';

/**
 * Submit a proof: a submission locator for a market's (challenge, verifier)
 * pair (F-005, "Submitting"). The repository is snapshotted now (`snapshots/`),
 * so a run never depends on it still existing (F-005-AC9), and a repository
 * that can't be copied is refused now, with a reason. The runner's job for it
 * must match the runner's published job schema, or nothing is queued
 * (F-005-AC8). Then it waits in verification's queue (`verification/service.ts`).
 *
 * The same locators again return the existing submission instead of a second
 * one: a stored `passed` or `rejected` verdict is reused without a new run, a
 * queued or running one is not run twice. After `couldnt_finish` it queues a
 * new one (F-005-AC2). Only submissions made by a market's due date count
 * for it.
 */
export async function createSubmission(
  input: { marketId: string; accountId: string; locator: SubmissionLocator; now?: Date },
  database: Db = getDb(),
): Promise<{ submission: Submission; created: boolean }> {
  const [market] = await database.select().from(markets).where(eq(markets.id, input.marketId));
  if (!market) throw new EngineError('not_found', `no market ${input.marketId}`);
  // What counts against the due date is when it was submitted, not when the snapshot was done.
  const now = input.now ?? new Date();
  // Checked here too, not only by the API: nothing reaches git unchecked.
  const parsed = SubmissionLocator.safeParse(input.locator);
  if (!parsed.success) {
    throw new ApiError(
      422,
      'invalid_job',
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  const git = canonical(parsed.data.git);
  const [pair] = await database
    .select({ challenge: challenges, verifier: verifiers })
    .from(challenges)
    .innerJoin(verifiers, eq(verifiers.id, market.verifierId))
    .where(eq(challenges.id, market.challengeId));
  const checked = checkValues(parametersOf(pair.verifier).submission.fields, parsed.data.params);
  if ('problem' in checked) throw new ApiError(422, 'invalid_job', `params.${checked.problem}`);
  const params = checked.values;

  const live = async () => {
    const [row] = await database
      .select()
      .from(submissions)
      .where(
        and(
          eq(submissions.challengeId, market.challengeId),
          eq(submissions.verifierId, market.verifierId),
          eq(submissions.repoUrl, git.repoUrl),
          eq(submissions.commit, git.commit),
          eq(submissions.params, params),
          // A verdict is everybody's. What isn't decided yet is only its own account's: another
          // account's run may end because that account can't pay for it.
          or(
            inArray(submissions.status, ['passed', 'rejected']),
            and(eq(submissions.accountId, input.accountId), ne(submissions.status, 'couldnt_finish')),
          ),
        ),
      )
      .orderBy(asc(submissions.createdAt))
      .limit(1);
    return row;
  };

  // Reuse comes first: a stored verdict is an answer even once the market is closed.
  const existing = await live();
  if (existing && existing.status !== 'snapshotting') return { submission: existing, created: false };
  if (existing) return { submission: await finishSnapshot(existing, database), created: false };
  if (market.status !== 'open') throw new EngineError('market_not_open', `market ${market.id} is ${market.status}`);
  if (now.getTime() >= market.dueAt.getTime()) {
    throw new EngineError('market_closed', `market ${market.id} is past its due date`);
  }
  if (pair.challenge.repoUrl && !pair.challenge.bundleSha256) {
    throw new ApiError(422, 'invalid_job', 'this challenge has no snapshot, so no run can judge it');
  }

  if (pair.verifier.manifest) await requireQuota(input.accountId, pair.verifier.manifest, database);
  const { accountId } = input;

  // Stored before the copy, which takes a while: the due date may pass meanwhile, and the market must wait.
  let submission: Submission;
  try {
    submission = await database.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`snapshotting:${accountId}`}, 0))`);
      const [open] = await tx
        .select({ n: count() })
        .from(submissions)
        .where(and(eq(submissions.accountId, accountId), eq(submissions.status, 'snapshotting')));
      if (open.n >= SNAPSHOTTING) {
        throw new ApiError(
          429,
          'snapshots_busy',
          'you have too many repositories being copied; wait for one to finish',
        );
      }
      const [row] = await tx
        .insert(submissions)
        .values({
          challengeId: market.challengeId,
          verifierId: market.verifierId,
          accountId: input.accountId,
          repoUrl: git.repoUrl,
          commit: git.commit,
          sha256: '',
          params,
          status: 'snapshotting',
          createdAt: now,
        })
        .returning();
      return row;
    });
  } catch (err) {
    const raced = isUniqueViolation(err) ? await live() : undefined;
    if (raced) return { submission: raced, created: false };
    throw err;
  }
  try {
    submission = await finishSnapshot(submission, database);
  } catch (err) {
    // Refused: it was never a submission.
    await database
      .delete(submissions)
      .where(and(eq(submissions.id, submission.id), eq(submissions.status, 'snapshotting')));
    throw err;
  }
  events.log('submission.created', { accountId: input.accountId, marketId: market.id });
  return { submission, created: true };
}

/**
 * Copies a submission's repository and starts its run. While the copy isn't
 * done, the submission is returned as it is, and `finishSnapshots` goes on.
 */
async function finishSnapshot(submission: Submission, database: Db, waitMs?: number): Promise<Submission> {
  const ref = { repoUrl: submission.repoUrl, commit: submission.commit };
  let taken;
  try {
    taken = await snapshot(ref, undefined, submission.accountId, waitMs);
  } catch (err) {
    if (err instanceof ApiError && err.code === 'snapshots_busy') return submission;
    throw err;
  }
  const { sha256, bundleSha256 } = taken.snapshot;
  const started = await database.transaction(async (tx) => {
    const [pair] = await tx
      .select({ challenge: challenges, verifier: verifiers })
      .from(challenges)
      .innerJoin(verifiers, eq(verifiers.id, submission.verifierId))
      .where(eq(challenges.id, submission.challengeId));
    const { challenge, verifier } = pair;
    if (!verifier.manifest) {
      try {
        parseJob(jobOf({ ...submission, sha256, bundleSha256 }, challenge, verifier));
      } catch (err) {
        if (err instanceof InvalidJobError) throw new ApiError(422, 'invalid_job', err.message);
        throw err;
      }
    }
    const [row] = await tx
      .update(submissions)
      .set({ sha256, bundleSha256, status: 'queued' })
      .where(and(eq(submissions.id, submission.id), eq(submissions.status, 'snapshotting')))
      .returning();
    // Someone else was faster.
    if (!row) return (await tx.select().from(submissions).where(eq(submissions.id, submission.id)))[0];
    if (verifier.manifest) await runSubmission(tx, row, challenge, verifier.manifest);
    return row;
  });
  wakeMachines();
  return started;
}

/** Submissions of an account whose repositories are being copied. */
const SNAPSHOTTING = 5;
/**
 * A copy takes as long as others are before it. One that takes this long needs
 * a look: until then, and then, the market waits for it. Only that a
 * repository can't be copied is the submission's fault.
 */
const GIVE_UP_MS = 86_400_000;

/** Goes on with submissions whose repositories are being copied. Every minute. Returns how many it ended or started. */
export async function finishSnapshots(
  database: Db = getDb(),
  now: Date = new Date(),
  alarms?: Alarms,
): Promise<number> {
  const waiting = await database
    .select()
    .from(submissions)
    .where(eq(submissions.status, 'snapshotting'))
    // Each account's oldest first, so nobody's many hold up others.
    .orderBy(
      sql`row_number() over (partition by ${submissions.accountId} order by ${submissions.createdAt})`,
      asc(submissions.createdAt),
    )
    .limit(20);
  let done = 0;
  for (const submission of waiting) {
    let reason: string | null = null;
    try {
      if ((await finishSnapshot(submission, database, 0)).status !== 'snapshotting') done++;
      else if (now.getTime() - submission.createdAt.getTime() > GIVE_UP_MS) {
        const [row] = await database
          .update(submissions)
          .set({ status: 'stalled', stalledReason: 'retries_exhausted' })
          .where(and(eq(submissions.id, submission.id), eq(submissions.status, 'snapshotting')))
          .returning();
        const message = 'its repository was not copied within a day';
        if (row) await alarms?.raise({ kind: 'retries_exhausted', submissionId: row.id, message });
        done++;
      }
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      // It was made in time. It starts when others of its account are over.
      if (err.code === 'too_many_runs') continue;
      reason = err.code;
    }
    if (!reason) continue;
    const [row] = await database
      .update(submissions)
      .set({ status: 'couldnt_finish', reason, message: 'The submission could not be started.', decidedAt: now })
      .where(and(eq(submissions.id, submission.id), eq(submissions.status, 'snapshotting')))
      .returning();
    if (row) await afterVerdict(row, database);
    done++;
  }
  return done;
}
