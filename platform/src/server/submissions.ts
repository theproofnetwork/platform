import {
  and,
  asc,
  count,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { accounts, challenges, markets, submissions, verifiers, type Market, type Submission } from '@/db/schema';
import { fetches, runs } from '@/db/verify-schema';
import { checkValues } from '@/lib/contract/parameters';
import { ExportLocator } from '@/lib/exports';
import { canonical, SubmissionLocator } from '@/lib/locators';
import { NO_RESUBMIT_WINDOW, RESUBMIT_WINDOW_MS } from '@/lib/submissions';
import { ApiError } from './api/errors';
import { requireReady } from './challenges';
import { fetchLimitReached } from './compute/fetches';
import { requireQuota, requireRoom, reserveSlice } from './compute/quota';
import { runSubmission } from './compute/submission';
import { wakeMachines } from './compute/wake';
import { lockPair } from './engine';
import { EngineError } from './errors';
import * as events from './events';
import { uploadedExport } from './exports';
import type { Db, Executor } from './ledger';
import { snapshot } from './snapshots';
import { requireSubmissionMethod } from './submission-methods';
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
 * for it, and the same code submitted again by its author within 2 days of a `couldnt_finish`, also past the due
 * date: it counts as made when the first one was (issue #85).
 *
 * A market paused by an admin (issue #16) still takes submissions, but holds them: they are stored and their
 * repositories copied, and their runs start once the market is resumed (`releaseHeld`).
 *
 * Whether the market still takes it is checked again where it is stored, under its markets' locks
 * (`lockCounted`, issue #205): one that loses the race with settlement is refused, never stored uncounted.
 */
export async function createSubmission(
  input: { marketId: string; accountId: string; method?: string; locator: SubmissionLocator; now?: Date },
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
  const method = requireSubmissionMethod(pair.verifier.manifest, 'repository', input.method);
  const checked = checkValues(method.fields, parsed.data.params);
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
          sql`${submissions.method} is not distinct from ${method.storedId}::text`,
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
  // The same code again after it couldn't finish: it keeps the time of the first (issue #85).
  const [again] = await database
    .select({ createdAt: submissions.createdAt })
    .from(submissions)
    .where(
      and(
        eq(submissions.challengeId, market.challengeId),
        eq(submissions.verifierId, market.verifierId),
        eq(submissions.accountId, input.accountId),
        eq(submissions.repoUrl, git.repoUrl),
        eq(submissions.commit, git.commit),
        eq(submissions.params, params),
        sql`${submissions.method} is not distinct from ${method.storedId}::text`,
        eq(submissions.status, 'couldnt_finish'),
        gt(submissions.decidedAt, new Date(now.getTime() - RESUBMIT_WINDOW_MS)),
        notInArray(sql`coalesce(${submissions.reason}, '')`, NO_RESUBMIT_WINDOW),
      ),
    )
    .orderBy(asc(submissions.createdAt))
    .limit(1);
  const countsAt = again?.createdAt ?? now;
  requireInTime(market, countsAt, again !== undefined);
  if (pair.challenge.repoUrl && !pair.challenge.bundleSha256) {
    throw new ApiError(422, 'invalid_job', 'this challenge has no snapshot, so no run can judge it');
  }
  // Before anything is copied or charged (issue #82).
  await requireReady(pair.verifier, database, 'submissions');

  // Everything the account could be refused for is checked now, the same whether or not the
  // repository was copied before (issue #144). A copy's own failure ends the submission later.
  await requireQuota(input.accountId, pair.verifier.manifest, database, method.entrypoint);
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
      await lockCounted(tx, market, countsAt, again !== undefined);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`snapshotting:${accountId}`}, 0))`);
      const [open] = await tx
        .select({ n: count() })
        .from(submissions)
        .where(and(eq(submissions.accountId, accountId), eq(submissions.status, 'snapshotting')));
      // Held ones start a run when their market is resumed, so they take a place too.
      const [held] = await tx
        .select({ n: count() })
        .from(submissions)
        .where(and(eq(submissions.accountId, accountId), isNotNull(submissions.heldAt)));
      if (open.n >= SNAPSHOTTING) {
        throw new ApiError(
          429,
          'too_many_snapshots',
          'you have too many repositories being copied; wait for one to finish',
        );
      }
      // Its run needs a place once the copy is there, so it takes one now, and its account must be
      // able to pay for it, as `runSubmission` checks once the copy is there.
      await requireRoom(accountId, tx, open.n + held.n);
      await reserveSlice(tx, accountId, pair.verifier.manifest, method.entrypoint);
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
          method: method.storedId,
          status: 'snapshotting',
          createdAt: now,
          countsAt,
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
 * Submit an export its submitter built and uploaded (issue #33), instead of a repository. The same rules
 * as `createSubmission` (reuse, the due date, the window after a `couldnt_finish`, paused markets), but
 * nothing is copied: the file is in the store already, under its account and sha256, and the run starts now
 * or is held. A pass on the same file is everybody's; anything else of it is its account's.
 */
export async function createExportSubmission(
  input: { marketId: string; accountId: string; method?: string; locator: ExportLocator; now?: Date },
  database: Db = getDb(),
): Promise<{ submission: Submission; created: boolean }> {
  const [market] = await database.select().from(markets).where(eq(markets.id, input.marketId));
  if (!market) throw new EngineError('not_found', `no market ${input.marketId}`);
  const now = input.now ?? new Date();
  const parsed = ExportLocator.safeParse(input.locator);
  if (!parsed.success) {
    throw new ApiError(
      422,
      'invalid_job',
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  const { sha256 } = parsed.data.export;
  const { accountId } = input;
  const [pair] = await database
    .select({ challenge: challenges, verifier: verifiers })
    .from(challenges)
    .innerJoin(verifiers, eq(verifiers.id, market.verifierId))
    .where(eq(challenges.id, market.challengeId));
  const method = requireSubmissionMethod(pair.verifier.manifest, 'upload', input.method);
  const checked = checkValues(method.fields, parsed.data.params ?? {});
  if ('problem' in checked) throw new ApiError(422, 'invalid_job', `params.${checked.problem}`);
  const params = checked.values;
  const sameFile = and(
    eq(submissions.challengeId, market.challengeId),
    eq(submissions.verifierId, market.verifierId),
    isNotNull(submissions.exportBytes),
    eq(submissions.sha256, sha256),
    eq(submissions.params, params),
    sql`${submissions.method} is not distinct from ${method.storedId}::text`,
  );
  const live = async () => {
    const [row] = await database
      .select()
      .from(submissions)
      .where(
        and(
          sameFile,
          // As for a repository: a pass is everybody's, a rejection private (issue #144).
          or(
            eq(submissions.status, 'passed'),
            and(eq(submissions.accountId, accountId), notInArray(submissions.status, ['couldnt_finish', 'stalled'])),
          ),
        ),
      )
      .orderBy(asc(submissions.createdAt))
      .limit(1);
    return row;
  };
  const existing = await live();
  if (existing) return { submission: existing, created: false };
  if (market.status !== 'open') throw new EngineError('market_not_open', `market ${market.id} is ${market.status}`);
  // The same file again after it couldn't finish: it keeps the time of the first (issue #85).
  const [again] = await database
    .select({ createdAt: submissions.createdAt })
    .from(submissions)
    .where(
      and(
        sameFile,
        eq(submissions.accountId, accountId),
        eq(submissions.status, 'couldnt_finish'),
        gt(submissions.decidedAt, new Date(now.getTime() - RESUBMIT_WINDOW_MS)),
        notInArray(sql`coalesce(${submissions.reason}, '')`, NO_RESUBMIT_WINDOW),
      ),
    )
    .orderBy(asc(submissions.createdAt))
    .limit(1);
  const countsAt = again?.createdAt ?? now;
  requireInTime(market, countsAt, again !== undefined);
  if (pair.challenge.repoUrl && !pair.challenge.bundleSha256) {
    throw new ApiError(422, 'invalid_job', 'this challenge has no snapshot, so no run can judge it');
  }
  await requireReady(pair.verifier, database, 'submissions');
  const upload = await uploadedExport(accountId, sha256, database, now);
  await requireQuota(accountId, pair.verifier.manifest, database, method.entrypoint);
  let submission: Submission;
  try {
    submission = await database.transaction(async (tx) => {
      await lockCounted(tx, market, countsAt, again !== undefined);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`snapshotting:${accountId}`}, 0))`);
      // Copies and held ones each take a place once they run, as in `createSubmission`.
      const [waiting] = await tx
        .select({ n: count() })
        .from(submissions)
        .where(
          and(
            eq(submissions.accountId, accountId),
            or(eq(submissions.status, 'snapshotting'), isNotNull(submissions.heldAt)),
          ),
        );
      await requireRoom(accountId, tx, waiting.n);
      // Before it looks at its markets: a pause that commits meanwhile waits, or is seen.
      await lockPair(tx, market);
      const fate = await fateOf(tx, { challengeId: market.challengeId, verifierId: market.verifierId, createdAt: now });
      const [row] = await tx
        .insert(submissions)
        .values({
          challengeId: market.challengeId,
          verifierId: market.verifierId,
          accountId,
          repoUrl: null,
          commit: null,
          sha256,
          exportBytes: upload.bytes,
          exportSource: parsed.data.source ?? null,
          params,
          method: method.storedId,
          status: 'queued',
          heldAt: fate === 'run' ? null : now,
          createdAt: now,
          countsAt,
        })
        .returning();
      if (fate === 'run')
        await runSubmission(tx, row, pair.challenge, pair.verifier.manifest, { legacyUpload: upload.legacy });
      return row;
    });
  } catch (err) {
    const raced = isUniqueViolation(err) ? await live() : undefined;
    if (raced) return { submission: raced, created: false };
    throw err;
  }
  if (submission.heldAt)
    await releaseHeld({ challengeId: submission.challengeId, verifierId: submission.verifierId }, database);
  else wakeMachines();
  events.log('submission.created', { accountId, marketId: market.id });
  const [current] = await database.select().from(submissions).where(eq(submissions.id, submission.id));
  return { submission: current, created: true };
}

/** Refuses a submission its market can no longer take: one that counts as made after its due date. */
function requireInTime(market: Market, countsAt: Date, again: boolean): void {
  // A new one exactly at the due date is late; one submitted again keeps the time of the first (issue #85).
  if (again ? countsAt.getTime() > market.dueAt.getTime() : countsAt.getTime() >= market.dueAt.getTime()) {
    throw new EngineError('market_closed', `market ${market.id} is past its due date`);
  }
}

/**
 * The first step of the transaction that stores a submission (issue #205): it takes a share of the row lock of
 * its market, and of every other open market on its pair that it counts for, which settlement (`resolveIf`)
 * takes too. So a market settles either before the submission is stored, and the submission is refused, or after
 * it commits, and sees it as pending. Checked before the lock, a submission made just before the due date could
 * commit after the minute's `settleDue` had resolved its market NO, and never count. Shared, so submissions don't
 * wait for each other; first, and in id order, since market rows come before any other lock (`engine.ts`).
 */
async function lockCounted(tx: Executor, market: Market, countsAt: Date, again: boolean): Promise<void> {
  const locked = await tx
    .select()
    .from(markets)
    .where(
      and(
        eq(markets.challengeId, market.challengeId),
        eq(markets.verifierId, market.verifierId),
        or(eq(markets.id, market.id), and(eq(markets.status, 'open'), gte(markets.dueAt, countsAt))),
      ),
    )
    .orderBy(asc(markets.id))
    .for('share');
  const own = locked.find((m) => m.id === market.id);
  if (!own) throw new EngineError('not_found', `no market ${market.id}`);
  if (own.status !== 'open') throw new EngineError('market_not_open', `market ${own.id} is ${own.status}`);
  requireInTime(own, countsAt, again);
}

/**
 * Copies a submission's repository and starts its run, or holds it while
 * every open market it counts for is paused (`fateOf`). While the copy isn't
 * done, the submission is returned as it is, and `finishSnapshots` goes on.
 */
async function finishSnapshot(submission: Submission, database: Db, waitMs?: number): Promise<Submission> {
  if (submission.repoUrl === null || submission.commit === null) throw new Error('an export has no repository to copy');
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
    // Before it looks at its markets: a pause that commits meanwhile waits, or is seen.
    await lockPair(tx, submission);
    const [pair] = await tx
      .select({ challenge: challenges, verifier: verifiers })
      .from(challenges)
      .innerJoin(verifiers, eq(verifiers.id, submission.verifierId))
      .where(eq(challenges.id, submission.challengeId));
    const { challenge, verifier } = pair;
    const fate = await fateOf(tx, submission);
    const [row] = await tx
      .update(submissions)
      .set({ sha256, bundleSha256, sourcesSha256, status: 'queued', heldAt: fate === 'run' ? null : new Date() })
      .where(and(eq(submissions.id, submission.id), eq(submissions.status, 'snapshotting')))
      .returning();
    // Someone else was faster.
    if (!row) return (await tx.select().from(submissions).where(eq(submissions.id, submission.id)))[0];
    if (fate === 'run') await runSubmission(tx, row, challenge, verifier.manifest);
    return row;
  });
  // One that can only count for voided markets ends now, without a run.
  if (started.heldAt) await releaseHeld({ challengeId: started.challengeId, verifierId: started.verifierId }, database);
  else wakeMachines();
  return (await database.select().from(submissions).where(eq(submissions.id, started.id)))[0];
}

/**
 * What a submission's run waits for, under its pair's lock (`lockPair`). The
 * markets it counts for are those on its pair due at or after it was made:
 *
 *  - `run` when one of them is open and not paused, or none is open and not
 *    all were voided (a verdict is everybody's: it is kept for later);
 *  - `hold` when every open one is paused (issue #16);
 *  - `cancel` when all of them were voided: no market can use its verdict.
 */
async function fateOf(tx: Executor, s: Pick<Submission, 'challengeId' | 'verifierId' | 'createdAt'>) {
  const counted = await tx
    .select({ status: markets.status, pausedAt: markets.pausedAt })
    .from(markets)
    .where(
      and(
        eq(markets.challengeId, s.challengeId),
        eq(markets.verifierId, s.verifierId),
        gte(markets.dueAt, s.createdAt),
      ),
    );
  const open = counted.filter((m) => m.status === 'open');
  if (open.length > 0) return open.every((m) => m.pausedAt) ? ('hold' as const) : ('run' as const);
  if (counted.length > 0 && counted.every((m) => m.status === 'voided')) return 'cancel' as const;
  return 'run' as const;
}

/**
 * Starts the runs of held submissions whose markets were resumed, and ends
 * those whose markets were all voided, as `couldnt_finish` with the reason
 * `market_voided` and no run. On a pair, after a resume or a void, and on
 * every pair each minute (`finishSnapshots`), for those that had to wait for
 * room. Returns how many it started or ended.
 */
export async function releaseHeld(
  pair: { challengeId: string; verifierId: string } | null = null,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<number> {
  // Only those that can go on: a market they count for is open and not paused, or none is open. The others,
  // held for as long as their markets are paused, mustn't keep these waiting.
  const counted = (also: SQL) =>
    sql`exists (select 1 from ${markets} m where m.challenge_id = ${submissions.challengeId} and m.verifier_id = ${submissions.verifierId} and m.due_at >= ${submissions.createdAt} and ${also})`;
  const movable = sql`(${counted(sql`m.status = 'open' and m.paused_at is null`)} or not ${counted(sql`m.status = 'open'`)})`;
  const held = await database
    .select()
    .from(submissions)
    .where(
      and(
        isNotNull(submissions.heldAt),
        movable,
        pair ? eq(submissions.challengeId, pair.challengeId) : undefined,
        pair ? eq(submissions.verifierId, pair.verifierId) : undefined,
      ),
    )
    .orderBy(asc(submissions.createdAt))
    .limit(50);
  let done = 0;
  let started = false;
  for (const submission of held) {
    const stillHeld = and(eq(submissions.id, submission.id), isNotNull(submissions.heldAt));
    try {
      const outcome = await database.transaction(async (tx) => {
        await lockPair(tx, submission);
        const [row] = await tx.select().from(submissions).where(stillHeld).for('update');
        if (!row) return null;
        const fate = await fateOf(tx, row);
        if (fate === 'hold') return null;
        if (fate === 'cancel') return 'cancel' as const;
        // An uploaded export may have waited longer than the store keeps it (issue #33): a run couldn't read it.
        const upload = row.exportBytes === null ? null : await uploadedExport(row.accountId, row.sha256, tx, now);
        const [pairRow] = await tx
          .select({ challenge: challenges, verifier: verifiers })
          .from(challenges)
          .innerJoin(verifiers, eq(verifiers.id, row.verifierId))
          .where(eq(challenges.id, row.challengeId));
        const [released] = await tx
          .update(submissions)
          .set({ heldAt: null })
          .where(eq(submissions.id, row.id))
          .returning();
        await runSubmission(tx, released, pairRow.challenge, pairRow.verifier.manifest, {
          legacyUpload: upload?.legacy,
        });
        return 'started' as const;
      });
      if (outcome === 'started') {
        started = true;
        done++;
      }
      if (outcome === 'cancel') {
        const message = 'Every market it counted for was voided, so it was not run.';
        if (await endUnstarted(submission, 'market_voided', now, database, undefined, stillHeld, message)) done++;
      }
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      // It stays held, and starts when others of its account are over.
      if (err.code === 'too_many_runs') continue;
      const message =
        err.code === 'export_not_uploaded'
          ? 'Its uploaded export was no longer kept when its market was resumed. Upload it again and submit it.'
          : undefined;
      if (await endUnstarted(submission, err.code, now, database, undefined, stillHeld, message)) done++;
    }
  }
  if (started) wakeMachines();
  return done;
}

/**
 * After a void: ends the submissions on the pair whose run had already
 * started (or stalled) but that only voided markets count, as
 * `couldnt_finish` with reason `market_voided`. The web app can't stop a run
 * in the compute queue (its role can't change a job once queued,
 * `db/grants.ts`), so the run goes on and is paid for, but its verdict is
 * ignored: the outbox records a verdict only on a submission still waiting
 * for one. Returns how many it ended.
 */
export async function endVoidedRuns(
  pair: { challengeId: string; verifierId: string },
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<number> {
  const waiting = inArray(submissions.status, ['queued', 'verifying', 'stalled']);
  const live = await database
    .select()
    .from(submissions)
    .where(
      and(
        eq(submissions.challengeId, pair.challengeId),
        eq(submissions.verifierId, pair.verifierId),
        waiting,
        isNull(submissions.heldAt),
      ),
    );
  let ended = 0;
  for (const submission of live) {
    const row = await database.transaction(async (tx) => {
      await lockPair(tx, submission);
      if ((await fateOf(tx, submission)) !== 'cancel') return undefined;
      const message = 'Every market it counted for was voided: its run was not stopped, but its verdict is ignored.';
      const [done] = await tx
        .update(submissions)
        .set({ status: 'couldnt_finish', reason: 'market_voided', message, decidedAt: now })
        .where(and(eq(submissions.id, submission.id), waiting, isNull(submissions.heldAt)))
        .returning();
      return done;
    });
    if (row) {
      await afterVerdict(row, database);
      ended++;
    }
  }
  return ended;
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
async function goOn(submission: Submission, now: Date, database: Db, alarms?: Alarms): Promise<boolean> {
  try {
    return (await finishSnapshot(submission, database, 0)).status !== 'snapshotting';
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    // It was made in time. It starts when others of its account are over, or once the store is back
    // (our fault, not the submission's: after a day it stalls, below).
    if (err.code === 'too_many_runs' || err.code === 'snapshots_unavailable') return false;
    return endUnstarted(submission, err.code, now, database, alarms);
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
  const running = sql`(select count(*) from ${runs} r where r.account_id = ${submissions.accountId} and r.status = 'running')`;
  // Below the account's limit; `null` is none (#249).
  const room = sql`coalesce((select ${running} < a.max_open_runs from ${accounts} a where a.id = ${submissions.accountId}), true)`;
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
  for (const submission of [...ready, ...rest]) if (await goOn(submission, now, database, alarms)) done++;
  done += await releaseHeld(null, database, now);
  const overdue = await database
    .select({ submission: submissions, copied: sql<boolean>`${copied}` })
    .from(submissions)
    .where(and(waiting, lt(submissions.createdAt, new Date(now.getTime() - GIVE_UP_MS))))
    .orderBy(asc(submissions.createdAt))
    .limit(20);
  for (const { submission, copied: there } of overdue) {
    // Its account has had no room for it all day.
    if (there) {
      if (await endUnstarted(submission, 'too_many_runs', now, database, alarms)) done++;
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

async function endUnstarted(
  submission: Submission,
  reason: string,
  now: Date,
  database: Db,
  alarms: Alarms | undefined,
  waiting: SQL | undefined = and(eq(submissions.id, submission.id), eq(submissions.status, 'snapshotting')),
  message = 'The submission could not be started.',
): Promise<boolean> {
  const [row] = await database
    .update(submissions)
    .set({ status: 'couldnt_finish', reason, message, decidedAt: now, heldAt: null })
    .where(waiting)
    .returning();
  if (row) await afterVerdict(row, database, alarms);
  return row !== undefined;
}
