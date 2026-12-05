import { and, asc, eq, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm';
import { getDb } from '@/db';
import { marketHolds, markets, type Market, type Submission } from '@/db/schema';
import { submissionPath } from '@/lib/paths';
import { NO_RESUBMIT_WINDOW, RESUBMIT_WINDOW_MS } from '@/lib/submissions';
import { resolveIf, type Resolution } from '../engine';
import * as events from '../events';
import type { Db, Executor } from '../ledger';
import type { Alarms } from './alarms';

/**
 * Turns verdicts into market outcomes (F-005, "Outcome"; specs/platform.md):
 *
 *   - YES as soon as a submission made by its due date passes, or its code does: the same
 *     repository, commit and fields, passed in anyone's submission, also a later one (review of
 *     PR #119). The market records the one made in time.
 *   - NO once the due date has passed and every submission made by then has a
 *     verdict, none of them `passed`. A `stalled` submission has no verdict
 *     yet, so it holds the market open until operators act.
 *
 * A `couldnt_finish` says nothing about the proof (often our limits did it), so
 * it is no verdict for NO either (issue #85):
 * one made by the due date holds the market for `RESUBMIT_WINDOW_MS`
 * after its result, and its author may submit the same code again meanwhile,
 * also past the due date. That submission counts as made when the first one was
 * (`countsAt`). After the window it counts as not verified.
 *
 * Which of these holds is read in one statement, inside `resolveIf`, after the market's lock
 * (`decision`): a verdict that lands meanwhile is seen either as pending or as decided, never as
 * neither, so it can't let a market resolve NO that it would have resolved YES.
 *
 * Neither while an admin has paused the market (issue #16): the verdict is
 * stored, and `settleMarket` applies it when the market is resumed.
 */

/** After a verdict: resolve what it decides. Idempotent. With `alarms`, admins hear of a market it holds. */
export async function afterVerdict(submission: Submission, database: Db = getDb(), alarms?: Alarms): Promise<void> {
  events.log('submission.decided', { accountId: submission.accountId });
  const now = new Date();
  if (submission.status === 'passed') await resolvePassed(submission, database, now);
  const pair = { challengeId: submission.challengeId, verifierId: submission.verifierId };
  await settleDue(pair, database, now, alarms);
}

/**
 * `a` and `b` (aliases of `submissions`) are the same code on the same pair: a verdict on one is one on both. The
 * same repository, commit and values, or the same uploaded export (issue #33).
 */
const sameCode = (a: string, b: string): SQL =>
  sql.raw(
    `${a}.challenge_id = ${b}.challenge_id and ${a}.verifier_id = ${b}.verifier_id ` +
      `and ${a}.method is not distinct from ${b}.method and ${a}.params = ${b}.params ` +
      `and ((${a}.repo_url = ${b}.repo_url and ${a}.commit = ${b}.commit) ` +
      `or (${a}.export_bytes is not null and ${b}.export_bytes is not null and ${a}.sha256 = ${b}.sha256))`,
  );

/**
 * A pass resolves YES every open market on its pair that a submission of its code counts for: one
 * made by the due date, by whoever. `decision` picks the submission each market records.
 */
async function resolvePassed(submission: Submission, database: Db, now: Date): Promise<void> {
  const open = await database
    .select({ id: markets.id })
    .from(markets)
    .where(
      and(
        eq(markets.challengeId, submission.challengeId),
        eq(markets.verifierId, submission.verifierId),
        eq(markets.status, 'open'),
        isNull(markets.pausedAt),
        sql`${markets.dueAt} >= (select min(s.counts_at) from submissions s, submissions p
          where p.id = ${submission.id} and ${sameCode('s', 'p')})`,
      ),
    );
  for (const m of open) {
    await resolveIf(m.id, async (tx, market) => (await decision(tx, market, now)).resolution, database);
  }
}

/** A market that keeps failing to settle is reported once an hour, not with every minute's try (issue #87). */
const REMIND_MS = 3_600_000;

/**
 * Resolve every open market whose due date has passed and whose outcome is
 * now certain. Idempotent; the web Worker calls it every minute, and every verdict calls it for its own pair.
 * Each market is settled on its own: one that fails is logged (and, with `alarms`, reported) and tried
 * again next time, and the others go on (issue #87). With `alarms`, admins then hear of the markets that
 * started to wait for a resubmission and haven't been told yet (`tellHolds`).
 * Returns the ids of the markets it resolved.
 */
export async function settleDue(
  pair: { challengeId: string; verifierId: string } | null = null,
  database: Db = getDb(),
  now: Date = new Date(),
  alarms?: Alarms,
): Promise<string[]> {
  const due = await database
    .select()
    .from(markets)
    .where(
      and(
        eq(markets.status, 'open'),
        isNull(markets.pausedAt),
        lte(markets.dueAt, now),
        pair ? eq(markets.challengeId, pair.challengeId) : undefined,
        pair ? eq(markets.verifierId, pair.verifierId) : undefined,
      ),
    )
    .orderBy(asc(markets.dueAt));

  const resolved: string[] = [];
  for (const market of due) {
    try {
      if (await settleOne(market, database, now)) resolved.push(market.id);
    } catch (err) {
      console.error(
        JSON.stringify({ level: 'error', msg: 'market not settled', marketId: market.id, error: String(err) }),
      );
      // The first minute after its due date, and each hour after that.
      if (alarms && (now.getTime() - market.dueAt.getTime()) % REMIND_MS < 60_000) {
        const message = `Market ${market.id} is past its due date and could not be settled: ${String(err)}`;
        await alarms.raise({ kind: 'settle_failed', marketId: market.id, message }).catch(() => {});
      }
    }
  }
  if (alarms) await tellHolds(database, alarms, now);
  return resolved;
}

/**
 * Resolves one market if its outcome is certain now, as the verdicts so far would have: YES on a passing
 * submission made by its due date, NO once that date has passed with none left to decide. For a market
 * that was resumed (issue #16), which waited for both. Returns whether it resolved.
 */
export async function settleMarket(marketId: string, database: Db = getDb(), now: Date = new Date()): Promise<boolean> {
  const [market] = await database.select().from(markets).where(eq(markets.id, marketId));
  if (!market || market.status !== 'open' || market.pausedAt) return false;
  return settleOne(market, database, now);
}

/** Resolves one market if its outcome is certain, and records it when it starts to wait. Returns whether it resolved. */
async function settleOne(market: Market, database: Db, now: Date): Promise<boolean> {
  return resolveIf(
    market.id,
    async (tx, locked) => {
      const { resolution, hold } = await decision(tx, locked, now);
      if (hold) await recordHold(tx, locked.id, hold);
      return resolution;
    },
    database,
  );
}

/** What a market resolves on now: a resolution, or none, with the wait for a resubmission when that is why. */
interface Decision {
  resolution: Resolution | null;
  hold: Hold | null;
}

const PENDING = sql.raw(`('snapshotting', 'queued', 'verifying', 'stalled')`);

/**
 * Decides a market from one statement (see the top of this file). Called by `resolveIf` with the
 * market locked. Before its due date only a pass decides it.
 */
async function decision(tx: Executor, market: Market, now: Date): Promise<Decision> {
  const counted = sql`c.challenge_id = m.challenge_id and c.verifier_id = m.verifier_id and c.counts_at <= m.due_at`;
  const result = await tx.execute(sql`
    select
      -- A pass of its own first; else the first made in time whose code passed in someone's later submission.
      (select c.id from submissions c
        where ${counted}
          and (c.status = 'passed' or exists (select 1 from submissions p where ${sameCode('p', 'c')} and p.status = 'passed'))
        order by (c.status = 'passed') desc, c.counts_at, c.created_at, c.id
        limit 1) as solved_by,
      exists (select 1 from submissions c where ${counted} and c.status in ${PENDING}) as pending,
      h.id as held_by,
      h.decided_at as held_from
    from markets m
    left join lateral (${latestHold(now)}) h on true
    where m.id = ${market.id}`);
  const row = result.rows[0] as {
    solved_by: string | null;
    pending: boolean;
    held_by: string | null;
    held_from: string | Date | null;
  };
  if (row.solved_by) return { resolution: { verdict: 'yes', submissionId: row.solved_by }, hold: null };
  if (market.dueAt.getTime() > now.getTime() || row.pending) return { resolution: null, hold: null };
  if (row.held_by && row.held_from) {
    const until = new Date(new Date(row.held_from).getTime() + RESUBMIT_WINDOW_MS);
    return { resolution: null, hold: { until, submissionId: row.held_by } };
  }
  return { resolution: { verdict: 'no', submissionId: null }, hold: null };
}

/**
 * For market `m`: the submission whose wait ends last, of those that hold it now (issue #85). Only
 * one made by the due date holds a market, from its own result: one submitted again after the due
 * date doesn't start a new window. Nor does one whose code has since been rejected, nor one never
 * started for its account's own limits or given up on by an operator (`NO_RESUBMIT_WINDOW`).
 */
function latestHold(now: Date): SQL {
  const since = new Date(now.getTime() - RESUBMIT_WINDOW_MS);
  const exempt = sql.join(
    NO_RESUBMIT_WINDOW.map((r) => sql`${r}`),
    sql`, `,
  );
  return sql`
    select h.id, h.decided_at from submissions h
    where h.challenge_id = m.challenge_id and h.verifier_id = m.verifier_id and h.created_at <= m.due_at
      and h.status = 'couldnt_finish' and h.decided_at > ${since}
      and coalesce(h.reason, '') not in (${exempt})
      and not exists (select 1 from submissions later where ${sameCode('later', 'h')}
        and later.status in ('passed', 'rejected'))
    order by h.decided_at desc, h.id
    limit 1`;
}

/** The first time a market waits for a `couldnt_finish` to be submitted again, it is recorded (`market_holds`). */
async function recordHold(tx: Executor, marketId: string, hold: Hold): Promise<void> {
  const [first] = await tx
    .insert(marketHolds)
    .values({ marketId, submissionId: hold.submissionId })
    .onConflictDoNothing()
    .returning();
  if (first) events.log('market.held', { marketId });
}

/**
 * Tells admins, in one mail, of every market that started to wait for a resubmission and that
 * they haven't been told of yet, so they can look it over (decided on PR #119). `notified_at` is
 * set only once the alarm went out; until then each settling pass tries again. The rows stay
 * locked while it is sent, so two passes don't both send it. The alarm names markets and
 * submissions and links them, nothing more. Returns how many markets it told of.
 */
export async function tellHolds(database: Db, alarms: Alarms, now: Date = new Date()): Promise<number> {
  try {
    return await database.transaction(async (tx) => {
      const untold = await tx
        .select({ marketId: marketHolds.marketId, submissionId: marketHolds.submissionId })
        .from(marketHolds)
        .innerJoin(markets, eq(markets.id, marketHolds.marketId))
        .where(and(isNull(marketHolds.notifiedAt), eq(markets.status, 'open')))
        .orderBy(asc(marketHolds.createdAt), asc(marketHolds.marketId))
        .for('update', { of: marketHolds, skipLocked: true });
      if (untold.length === 0) return 0;
      const windows = await resubmitWindows(
        untold.map((u) => u.marketId),
        tx,
        now,
      );
      const origin = (process.env.BETTER_AUTH_URL ?? '').replace(/\/+$/, '');
      const lines = untold.map(({ marketId, submissionId }) => {
        const until = windows.get(marketId)?.until;
        return (
          `Market ${origin}/api/v1/markets/${marketId} waits${until ? ` until ${until.toISOString()}` : ''}: ` +
          `submission ${origin}${submissionPath(submissionId)} couldn't finish and may be submitted again.`
        );
      });
      const head =
        untold.length === 1
          ? 'A market is past its due date and waits instead of resolving NO'
          : `${untold.length} markets are past their due date and wait instead of resolving NO`;
      const one = untold.length === 1 ? untold[0] : null;
      await alarms.raise(
        {
          kind: 'resubmit_hold',
          message: [`${head}: a submission made in time couldn't finish. Look them over:`, ...lines].join('\n'),
          ...(one ? { marketId: one.marketId, submissionId: one.submissionId } : {}),
        },
        { mustDeliver: true },
      );
      await tx
        .update(marketHolds)
        .set({ notifiedAt: now })
        .where(
          inArray(
            marketHolds.marketId,
            untold.map((u) => u.marketId),
          ),
        );
      return untold.length;
    });
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'held markets not told', error: String(err) }));
    return 0;
  }
}

/** A market waiting for a `couldnt_finish` to be submitted again: until when, and for which. */
export interface Hold {
  until: Date;
  submissionId: string;
}

/**
 * Until when each of these markets waits for a `couldnt_finish` to be submitted again (issue #85), for
 * those that are past their due date, unresolved, and held (`latestHold`). The market page shows it
 * (`MarketView.resubmitUntil`).
 */
export async function resubmitWindows(
  marketIds: readonly string[],
  database: Executor,
  now: Date = new Date(),
): Promise<Map<string, Hold>> {
  if (marketIds.length === 0) return new Map();
  const result = await database.execute(sql`
    select m.id as market_id, h.id as held_by, h.decided_at as held_from
    from markets m
    join lateral (${latestHold(now)}) h on true
    where m.id in (${sql.join(
      marketIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
      and m.status = 'open' and m.due_at <= ${now}`);
  const rows = result.rows as Array<{ market_id: string; held_by: string; held_from: string | Date }>;
  return new Map(
    rows.map((r) => [
      r.market_id,
      { until: new Date(new Date(r.held_from).getTime() + RESUBMIT_WINDOW_MS), submissionId: r.held_by },
    ]),
  );
}

/** The permanent URL of a verdict's evidence (F-005-AC6). */
export function evidenceUrl(submissionId: string): string {
  const origin = (process.env.BETTER_AUTH_URL ?? '').replace(/\/+$/, '');
  return `${origin}/api/v1/submissions/${submissionId}/evidence`;
}
