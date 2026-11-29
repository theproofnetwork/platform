import { and, asc, eq, gt, gte, inArray, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { marketHolds, markets, submissions, type Market, type Submission } from '@/db/schema';
import { submissionPath } from '@/lib/paths';
import { NO_RESUBMIT_WINDOW, RESUBMIT_WINDOW_MS } from '@/lib/submissions';
import { resolve } from '../engine';
import * as events from '../events';
import type { Db, Executor } from '../ledger';
import type { Alarms } from './alarms';

/**
 * Turns verdicts into market outcomes (F-005, "Outcome"; specs/platform.md):
 *
 *   - YES as soon as a submission made by its due date passes;
 *   - NO once the due date has passed and every submission made by then has a
 *     verdict, none of them `passed`. A `stalled` submission has no verdict
 *     yet, so it holds the market open until operators act.
 *
 * A `couldnt_finish` says nothing about the proof (often our limits did it), so
 * it is no verdict for NO either (issue #85; `docs/ai-notes/market-lifecycle.md`,
 * problem 2): one made by the due date holds the market for `RESUBMIT_WINDOW_MS`
 * after its result, and its author may submit the same code again meanwhile,
 * also past the due date. That submission counts as made when the first one was
 * (`countsAt`). After the window it counts as not verified.
 *
 * Neither while an admin has paused the market (issue #16): the verdict is
 * stored, and `settleMarket` applies it when the market is resumed.
 */

/** After a verdict: resolve what it decides. Idempotent. With `alarms`, admins hear of a market it holds. */
export async function afterVerdict(submission: Submission, database: Db = getDb(), alarms?: Alarms): Promise<void> {
  events.log('submission.decided', { accountId: submission.accountId });
  if (submission.status === 'passed') await resolvePassed(submission, database);
  const pair = { challengeId: submission.challengeId, verifierId: submission.verifierId };
  await settleDue(pair, database, new Date(), alarms);
}

/** A pass resolves YES every open market on its pair whose due date it was made by. */
async function resolvePassed(submission: Submission, database: Db): Promise<void> {
  const open = await database
    .select({ id: markets.id })
    .from(markets)
    .where(
      and(
        eq(markets.challengeId, submission.challengeId),
        eq(markets.verifierId, submission.verifierId),
        eq(markets.status, 'open'),
        isNull(markets.pausedAt),
        gte(markets.dueAt, submission.countsAt),
      ),
    );
  for (const m of open) await resolve(m.id, 'yes', submission.id, database);
}

/** A market that keeps failing to settle is reported once an hour, not with every minute's try (issue #87). */
const REMIND_MS = 3_600_000;

/**
 * Resolve every open market whose outcome is now certain: those past their due date, and those that a
 * counted submission passed, which a verdict resolves at once but which may have missed it, for instance
 * when a resume's settling failed (M1ngXU's review of #132). Paused ones wait. Idempotent; the web Worker calls it every minute, and every verdict calls it for its own pair.
 * Each market is settled on its own: one that fails is logged (and, with `alarms`, reported) and tried
 * again next time, and the others go on (issue #87).
 * Returns the ids of the markets it resolved.
 */
export async function settleDue(
  pair: { challengeId: string; verifierId: string } | null = null,
  database: Db = getDb(),
  now: Date = new Date(),
  alarms?: Alarms,
): Promise<string[]> {
  const hasPass = sql<boolean>`exists (select 1 from ${submissions} s where s.challenge_id = ${markets.challengeId} and s.verifier_id = ${markets.verifierId} and s.created_at <= ${markets.dueAt} and s.status = 'passed')`;
  const due = await database
    .select()
    .from(markets)
    .where(
      and(
        eq(markets.status, 'open'),
        isNull(markets.pausedAt),
        or(lte(markets.dueAt, now), hasPass),
        pair ? eq(markets.challengeId, pair.challengeId) : undefined,
        pair ? eq(markets.verifierId, pair.verifierId) : undefined,
      ),
    )
    .orderBy(asc(markets.dueAt));

  const resolved: string[] = [];
  for (const market of due) {
    try {
      if (await settleOne(market, database, now, alarms)) resolved.push(market.id);
    } catch (err) {
      console.error(
        JSON.stringify({ level: 'error', msg: 'market not settled', marketId: market.id, error: String(err) }),
      );
      // The first minute after its due date, and each hour after that; before it (a pass), each hour.
      const due = now >= market.dueAt;
      const since = due ? now.getTime() - market.dueAt.getTime() : now.getTime();
      if (alarms && since % REMIND_MS < 60_000) {
        const message = `Market ${market.id} is ${due ? 'past its due date' : 'passed'} and could not be settled: ${String(err)}`;
        await alarms.raise({ kind: 'settle_failed', marketId: market.id, message }).catch(() => {});
      }
    }
  }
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

/**
 * Resolves one market if its outcome is certain. Returns whether it did. In a transaction too: a resume
 * settles the market it resumed in its own (`market-admin.resume`).
 */
export async function settleOne(
  market: Market,
  database: Executor,
  now: Date = new Date(),
  alarms?: Alarms,
): Promise<boolean> {
  const counted = and(
    eq(submissions.challengeId, market.challengeId),
    eq(submissions.verifierId, market.verifierId),
    lte(submissions.countsAt, market.dueAt),
  );
  const [passed] = await database
    .select()
    .from(submissions)
    .where(and(counted, eq(submissions.status, 'passed')))
    .orderBy(asc(submissions.countsAt), asc(submissions.createdAt))
    .limit(1);
  if (passed) return resolve(market.id, 'yes', passed.id, database);
  if (now.getTime() < market.dueAt.getTime()) return false;
  const [pending] = await database
    .select({ n: sql<number>`count(*)::int` })
    .from(submissions)
    .where(and(counted, inArray(submissions.status, ['snapshotting', 'queued', 'verifying', 'stalled'])));
  if (pending.n > 0) return false;
  const held = (await resubmitWindows([market.id], database, now)).get(market.id);
  if (held) {
    if (alarms) await noteHold(market, held, alarms, database);
    return false;
  }
  return resolve(market.id, 'no', null, database);
}

/**
 * The first time a market waits for a `couldnt_finish` to be submitted again, it is recorded
 * (`market_holds`) and admins are told, once, so they can look it over (decided on PR #119). The
 * alarm names the market and the submission and links them, nothing more.
 */
async function noteHold(market: Market, held: Hold, alarms: Alarms, database: Db): Promise<void> {
  const [first] = await database
    .insert(marketHolds)
    .values({ marketId: market.id, submissionId: held.submissionId })
    .onConflictDoNothing()
    .returning();
  if (!first) return;
  events.log('market.held', { marketId: market.id });
  const origin = (process.env.BETTER_AUTH_URL ?? '').replace(/\/+$/, '');
  const message =
    `Market ${market.id} is past its due date and waits until ${held.until.toISOString()} instead of resolving NO: ` +
    `submission ${held.submissionId} couldn't finish and may be submitted again until then. Look it over: ` +
    `${origin}/api/v1/markets/${market.id} and ${origin}${submissionPath(held.submissionId)}`;
  await alarms
    .raise({ kind: 'market_held', marketId: market.id, submissionId: held.submissionId, message })
    .catch(() => {});
}

/** A market waiting for a `couldnt_finish` to be submitted again: until when, and for which. */
export interface Hold {
  until: Date;
  submissionId: string;
}

/**
 * Until when each of these markets waits for a `couldnt_finish` to be submitted again (issue #85), for
 * those that are past their due date, unresolved, and held. Only a submission made by the due date holds
 * a market, from its own result: one submitted again after the due date doesn't start a new window. Nor
 * does one whose code has since been rejected, nor one never started for its account's own limits
 * (`NO_RESUBMIT_WINDOW`). The market page shows it (`MarketView.resubmitUntil`).
 */
export async function resubmitWindows(
  marketIds: readonly string[],
  database: Db,
  now: Date = new Date(),
): Promise<Map<string, Hold>> {
  if (marketIds.length === 0) return new Map();
  const since = new Date(now.getTime() - RESUBMIT_WINDOW_MS);
  const rows = await database
    .select({
      marketId: markets.id,
      decidedAt: sql<string>`max(${submissions.decidedAt})`,
      // The one whose result started the wait that ends last.
      submissionId: sql<string>`(array_agg(${submissions.id} order by ${submissions.decidedAt} desc))[1]`,
    })
    .from(markets)
    .innerJoin(
      submissions,
      and(
        eq(submissions.challengeId, markets.challengeId),
        eq(submissions.verifierId, markets.verifierId),
        lte(submissions.createdAt, markets.dueAt),
      ),
    )
    .where(
      and(
        inArray(markets.id, [...marketIds]),
        eq(markets.status, 'open'),
        lte(markets.dueAt, now),
        eq(submissions.status, 'couldnt_finish'),
        gt(submissions.decidedAt, since),
        notInArray(sql`coalesce(${submissions.reason}, '')`, NO_RESUBMIT_WINDOW),
        sql`not exists (select 1 from ${submissions} later where later.challenge_id = ${submissions.challengeId}
          and later.verifier_id = ${submissions.verifierId} and later.repo_url = ${submissions.repoUrl}
          and later.commit = ${submissions.commit} and later.params = ${submissions.params}
          and later.status in ('passed', 'rejected'))`,
      ),
    )
    .groupBy(markets.id);
  return new Map(
    rows.map((r) => [
      r.marketId,
      { until: new Date(new Date(r.decidedAt).getTime() + RESUBMIT_WINDOW_MS), submissionId: r.submissionId },
    ]),
  );
}

/** The permanent URL of a verdict's evidence (F-005-AC6). */
export function evidenceUrl(submissionId: string): string {
  const origin = (process.env.BETTER_AUTH_URL ?? '').replace(/\/+$/, '');
  return `${origin}/api/v1/submissions/${submissionId}/evidence`;
}
