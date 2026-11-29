import { and, asc, count, eq, lt, notInArray, or, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { challenges, markets, submissions, verifiers, type Submission } from '@/db/schema';
import { fetches, runs } from '@/db/verify-schema';
import { VERIFY } from '@/lib/contract';
import { checkValues, parametersOf } from '@/lib/contract/parameters';
import { canonical, SubmissionLocator } from '@/lib/locators';
import { ApiError } from './api/errors';
import { requireReady } from './challenges';
import { fetchLimitReached } from './compute/fetches';
import { OPEN_RUNS, requireQuota, requireRoom, reserveSlice } from './compute/quota';
import { runSubmission } from './compute/submission';
import { wakeMachines } from './compute/wake';
import { EngineError } from './errors';
import * as events from './events';
import type { Db } from './ledger';
import { snapshot } from './snapshots';
import type { Alarms } from './verification/alarms';
import { afterVerdict } from './verification/outcome';

/**
 * Submit a proof: a submission locator for a market's (challenge, verifier)
 * pair (F-005, "Submitting"). It is stored as `snapshotting`, and
 * `finishSnapshots` (every minute) copies the repository (`snapshots/`), so a
 * run never depends on it still existing (F-005-AC9), and starts its run in
 * the compute queue (`compute/queue.ts`). A repository that can't be copied
 * ends it as `couldnt_finish`, with the reason.
 *
 * A new submission is always answered `snapshotting`, after every check of
 * the account, and before any copy is looked at (issue #144): copies are
 * shared by repository and commit, so answering `queued` at once, or a
 * failure, would tell another account that somebody submitted that commit.
 *
 * The same locators again return the existing submission instead of a second
 * one: a stored `passed` verdict (anyone's) or `rejected` verdict (the same
 * account's: a rejection is private, issue #144) is reused without a new run, a
 * queued or running one is not run twice. After `couldnt_finish` it queues a
 * new one (F-005-AC2), and after `stalled`, which was our fault. Only submissions made by a market's due date count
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
          // A pass is everybody's: it is public. Anything else is only its own account's: a rejection
          // is private to its submitter (issue #144), and another account's run may end because that
          // account can't pay for it.
          or(
            eq(submissions.status, 'passed'),
            and(
              eq(submissions.accountId, input.accountId),
              notInArray(submissions.status, ['couldnt_finish', 'stalled']),
            ),
          ),
        ),
      )
      .orderBy(asc(submissions.createdAt))
      .limit(1);
    return row;
  };

  // Reuse comes first: a stored verdict is an answer even once the market is closed. An own
  // submission still being copied is returned as it is: `finishSnapshots` goes on with it.
  const existing = await live();
  if (existing) return { submission: existing, created: false };
  if (market.status !== 'open') throw new EngineError('market_not_open', `market ${market.id} is ${market.status}`);
  if (now.getTime() >= market.dueAt.getTime()) {
    throw new EngineError('market_closed', `market ${market.id} is past its due date`);
  }
  if (pair.challenge.repoUrl && !pair.challenge.bundleSha256) {
    throw new ApiError(422, 'invalid_job', 'this challenge has no snapshot, so no run can judge it');
  }
  // Before anything is copied or charged (issue #82).
  await requireReady(pair.verifier, database, 'submissions');

  // Everything the account could be refused for is checked now, the same whether or not the
  // repository was copied before (issue #144). A copy's own failure ends the submission later.
  await requireQuota(input.accountId, pair.verifier.manifest, database);
  const { accountId } = input;
  if (await fetchLimitReached(database, accountId, now)) {
    throw new ApiError(
      429,
      'too_many_snapshots',
      'you have too many repositories being copied; wait for one to finish, or until tomorrow',
    );
  }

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
          'too_many_snapshots',
          'you have too many repositories being copied; wait for one to finish',
        );
      }
      // Its run needs a place once the copy is there, so it takes one now, and its account must be
      // able to pay for it, as `runSubmission` checks once the copy is there.
      await requireRoom(accountId, tx, open.n);
      await reserveSlice(tx, accountId, pair.verifier.manifest, VERIFY);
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
  const sourcesSha256 = taken.sources?.sha256 ?? null;
  const started = await database.transaction(async (tx) => {
    const [pair] = await tx
      .select({ challenge: challenges, verifier: verifiers })
      .from(challenges)
      .innerJoin(verifiers, eq(verifiers.id, submission.verifierId))
      .where(eq(challenges.id, submission.challengeId));
    const { challenge, verifier } = pair;
    const [row] = await tx
      .update(submissions)
      .set({ sha256, bundleSha256, sourcesSha256, status: 'queued' })
      .where(and(eq(submissions.id, submission.id), eq(submissions.status, 'snapshotting')))
      .returning();
    // Someone else was faster.
    if (!row) return (await tx.select().from(submissions).where(eq(submissions.id, submission.id)))[0];
    await runSubmission(tx, row, challenge, verifier.manifest);
    return row;
  });
  wakeMachines();
  return started;
}

/**
 * Goes on with one submission now, as `finishSnapshots` would: for the seed,
 * scripts and tests, which can't wait for the minute. Its submission as it is
 * afterwards; one that isn't being copied is returned as it is.
 */
export async function copySubmission(id: string, database: Db = getDb()): Promise<Submission> {
  const [row] = await database.select().from(submissions).where(eq(submissions.id, id));
  if (!row) throw new EngineError('not_found', `no submission ${id}`);
  if (row.status === 'snapshotting') await goOn(row, new Date(), database);
  return (await database.select().from(submissions).where(eq(submissions.id, id)))[0];
}

/** One step of `finishSnapshots` for one submission. Whether it ended or started. */
async function goOn(submission: Submission, now: Date, database: Db): Promise<boolean> {
  try {
    return (await finishSnapshot(submission, database, 0)).status !== 'snapshotting';
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    // It was made in time. It starts when others of its account are over, or once the store is back
    // (our fault, not the submission's: after a day it stalls, below).
    if (err.code === 'too_many_runs' || err.code === 'snapshots_unavailable') return false;
    return endUnstarted(submission, err.code, now, database);
  }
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
  const waiting = eq(submissions.status, 'snapshotting');
  // A fetch that ended, whatever it is: nothing is left to wait for.
  const copied = sql`exists (select 1 from ${fetches} f where f.repo_url = ${submissions.repoUrl} and f.commit = ${submissions.commit} and f.keep_file = '' and f.status in ('done', 'failed'))`;
  const room = sql`(select count(*) from ${runs} r where r.account_id = ${submissions.accountId} and r.status = 'running') < ${OPEN_RUNS}`;
  // Each account's oldest first, so nobody's many hold up others.
  const turn = sql`row_number() over (partition by ${submissions.accountId} order by ${submissions.createdAt})`;
  const ready = await database
    .select()
    .from(submissions)
    .where(and(waiting, copied, room))
    .orderBy(turn, asc(submissions.createdAt))
    .limit(50);
  // Of the others, some at a time: those that can't go on must not hold up the rest.
  const rest = await database
    .select()
    .from(submissions)
    .where(and(waiting, sql`not ${copied}`))
    .orderBy(sql`random()`)
    .limit(20);
  let done = 0;
  for (const submission of [...ready, ...rest]) if (await goOn(submission, now, database)) done++;
  const overdue = await database
    .select({ submission: submissions, copied: sql<boolean>`${copied}` })
    .from(submissions)
    .where(and(waiting, lt(submissions.createdAt, new Date(now.getTime() - GIVE_UP_MS))))
    .orderBy(asc(submissions.createdAt))
    .limit(20);
  for (const { submission, copied: there } of overdue) {
    // Its account has had no room for it all day.
    if (there) {
      if (await endUnstarted(submission, 'too_many_runs', now, database)) done++;
      continue;
    }
    const [row] = await database
      .update(submissions)
      .set({ status: 'stalled', stalledReason: 'retries_exhausted' })
      .where(and(eq(submissions.id, submission.id), waiting))
      .returning();
    if (!row) continue;
    const message = 'its repository was not copied within a day';
    await alarms?.raise({ kind: 'retries_exhausted', submissionId: row.id, message });
    done++;
  }
  return done;
}

async function endUnstarted(submission: Submission, reason: string, now: Date, database: Db): Promise<boolean> {
  const [row] = await database
    .update(submissions)
    .set({ status: 'couldnt_finish', reason, message: 'The submission could not be started.', decidedAt: now })
    .where(and(eq(submissions.id, submission.id), eq(submissions.status, 'snapshotting')))
    .returning();
  if (row) await afterVerdict(row, database);
  return row !== undefined;
}
