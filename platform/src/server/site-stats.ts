import { sql, type SQL } from 'drizzle-orm';
import { getDb } from '@/db';
import { accounts, comments, markets, orders, submissions } from '@/db/schema';
import { TEAM_INSTITUTION } from '@/lib/ranking';
import { statsSince, type SiteStats, type StatsPeriod } from '@/lib/site-stats';
import type { Db } from './ledger';
import { rankedInstitutions } from './views';

/**
 * Numbers for the whole site (#372): accounts, institutions, what was traded, markets, proofs and comments in a
 * period. For `GET /api/v1/stats` and the banner at the top of every page (`components/StatsBanner.tsx`, whose rules
 * are `lib/stat-highlights.ts`). Site-wide only: no count belongs to a person (the ranking keeps those private, #78).
 *
 * - **Accounts** are those the ranking lists (#335, #299): not the house's (which includes every market's maker), not
 *   the platform's own, not an admin's, not the team's (institution `qedmarket`). An account is made only once its address is confirmed (`ensureAccountForUser`),
 *   so each one counts as confirmed; agents' accounts (`is_bot`) are counted apart from people's.
 * - **Institutions** are asked of `rankedInstitutions`, the one place that knows which are shown (#343, #370).
 * - **Volume** is what `markets.volume_micro` adds up: every fill by the size of its cost, buys and sales alike
 *   (the engine's `tradedMicro`), so it is the number the markets and the ranking already show. Nothing is
 *   recomputed in money terms: `abs(cost_micro)` summed, and for all time the markets' own cached sum.
 * - **Active traders** are accounts with a fill in the period, counted as accounts are (no platform, no admin);
 *   **active agents** are those of them that are agents' own accounts.
 * - **Live visitors** (people on the site now) are not counted here: they are a live number from Umami, read and kept
 *   half a minute by `server/live-visitors.ts`, so the minute-old counts above never hold a stale one.
 *
 * The reads: one statement per period. Fills in a period are found by `orders_created_idx`, comments by
 * `comments_created_idx`, markets opened by `markets_created_idx`. Accounts and submissions have no index on their
 * creation time, and need none: they are tables of thousands of rows (an account is a person, a submission is a
 * checked proof), so reading them whole costs less than keeping one more index on every write.
 */

/** How long an answer is kept, in milliseconds: a busy page never reads the database more than this often. */
export const SITE_STATS_TTL_MS = 60_000;

/** An account the site counts: not the house's, the platform's own, an admin's or the team's (as `ranking()` does). */
const COUNTED = sql`not a.is_house and not a.is_platform and not a.is_admin
  and a.institution is distinct from ${TEAM_INSTITUTION}`;

/** `column >= since`, or nothing to test for `all`. */
function within(column: SQL, since: Date | null): SQL {
  return since === null ? sql`true` : sql`${column} >= ${since.toISOString()}::timestamptz`;
}

type Row = {
  accounts_total: number;
  accounts_people: number;
  accounts_agents: number;
  accounts_new: number;
  accounts_new_people: number;
  accounts_new_agents: number;
  volume: string;
  trades: string;
  active_traders: number;
  active_agents: number;
  all_volume: string;
  all_trades: string;
  markets_open: number;
  markets_opened: number;
  markets_resolved: number;
  problems_solved: number;
  proofs_submitted: number;
  proofs_accepted: number;
  proofs_all_submitted: number;
  proofs_all_accepted: number;
  comments: number;
};

/**
 * The numbers for `period`, counted now (not from the cache). `now` ends the period: a rolling window, so "7d" is
 * the last 168 hours, not the calendar week.
 */
export async function computeSiteStats(
  period: StatsPeriod,
  database: Db = getDb(),
  now: Date = new Date(),
  /** How many institutions are shown, when the caller already has it (one count serves every period). */
  institutionsShown?: number | Promise<number>,
): Promise<SiteStats> {
  const since = statsSince(period, now);
  const nowIso = now.toISOString();
  // What a fill in the period adds up to: the cached per-market sums for all time, the fills themselves otherwise.
  const trading =
    since === null
      ? sql`select coalesce(sum(volume_micro), 0)::text as volume, coalesce(sum(order_count), 0)::text as trades from ${markets}`
      : sql`select coalesce(sum(abs(o.cost_micro)), 0)::text as volume, count(*)::text as trades
          from ${orders} o where o.resting_order_id is null and ${within(sql`o.created_at`, since)}`;
  // Accounts that traded: for all time, a look-up per account on its own index; for a period, the period's fills.
  // `agentsOnly` counts the same accounts that are agents' own: one more column of the same read, not a second one.
  const active = (agentsOnly: boolean) =>
    since === null
      ? sql`(select count(*)::int from counted c where ${agentsOnly ? sql`c.is_bot and` : sql``}
          exists (select 1 from ${orders} o where o.account_id = c.id))`
      : sql`(select count(distinct o.account_id)::int from ${orders} o
          where ${within(sql`o.created_at`, since)} and o.account_id in
            (select id from counted ${agentsOnly ? sql`where is_bot` : sql``}))`;
  const [result, shown] = await Promise.all([
    database.execute<Row>(sql`
    with counted as (
      select a.id, a.is_bot, a.created_at from ${accounts} a where ${COUNTED}
    ), trading as (${trading})
    select
      (select count(*)::int from counted) as accounts_total,
      (select count(*)::int from counted where not is_bot) as accounts_people,
      (select count(*)::int from counted where is_bot) as accounts_agents,
      (select count(*)::int from counted where ${within(sql`created_at`, since)}) as accounts_new,
      (select count(*)::int from counted where not is_bot and ${within(sql`created_at`, since)}) as accounts_new_people,
      (select count(*)::int from counted where is_bot and ${within(sql`created_at`, since)}) as accounts_new_agents,
      (select volume from trading) as volume,
      (select trades from trading) as trades,
      ${active(false)} as active_traders,
      ${active(true)} as active_agents,
      (select coalesce(sum(volume_micro), 0)::text from ${markets}) as all_volume,
      (select coalesce(sum(order_count), 0)::text from ${markets}) as all_trades,
      (select count(*)::int from ${markets} where status = 'open' and due_at > ${nowIso}::timestamptz) as markets_open,
      (select count(*)::int from ${markets} where ${within(sql`created_at`, since)}) as markets_opened,
      (select count(*)::int from ${markets} where status = 'resolved' and ${within(sql`resolved_at`, since)}) as markets_resolved,
      (select count(distinct problem_id)::int from ${markets}
        where status = 'resolved' and resolved_submission_id is not null and ${within(sql`resolved_at`, since)}) as problems_solved,
      (select count(*)::int from ${submissions} where ${within(sql`created_at`, since)}) as proofs_submitted,
      (select count(*)::int from ${submissions}
        where status = 'passed' and ${within(sql`coalesce(decided_at, created_at)`, since)}) as proofs_accepted,
      (select count(*)::int from ${submissions}) as proofs_all_submitted,
      (select count(*)::int from ${submissions} where status = 'passed') as proofs_all_accepted,
      (select count(*)::int from ${comments} where removed_at is null and ${within(sql`created_at`, since)}) as comments`),
    institutionsShown ?? rankedInstitutions(database).then((rows) => rows.length),
  ]);
  const r = result.rows[0];
  return {
    period,
    since,
    generatedAt: now,
    accounts: {
      total: r.accounts_total,
      people: r.accounts_people,
      agents: r.accounts_agents,
      new: r.accounts_new,
      newPeople: r.accounts_new_people,
      newAgents: r.accounts_new_agents,
    },
    institutions: { shown },
    trading: {
      volumeMicro: BigInt(r.volume),
      trades: Number(r.trades),
      activeTraders: r.active_traders,
      activeAgents: r.active_agents,
      allTimeVolumeMicro: BigInt(r.all_volume),
      allTimeTrades: Number(r.all_trades),
    },
    markets: {
      open: r.markets_open,
      opened: r.markets_opened,
      resolved: r.markets_resolved,
      problemsSolved: r.problems_solved,
    },
    proofs: {
      submitted: r.proofs_submitted,
      accepted: r.proofs_accepted,
      allTimeSubmitted: r.proofs_all_submitted,
      allTimeAccepted: r.proofs_all_accepted,
    },
    comments: { count: r.comments },
  };
}

/**
 * What this isolate has counted, by period. On Workers a request may land on any isolate, so this is not one cache
 * for the site: it holds each isolate to one read per period a minute, which is what a busy page needs (a banner on
 * every page view must not be a query on every page view), and an answer may be up to a minute old, plus a minute
 * more for a client that caches the response (`Cache-Control`, `GET /stats`). No shared store: the numbers are not
 * worth a binding. The promise is kept, not the value, so requests that arrive while one is being counted share it.
 */
const kept = new Map<StatsPeriod, { at: number; stats: Promise<SiteStats> }>();
/** The count of shown institutions, which every period shares: one read a minute, not one per period. */
let keptInstitutions: { at: number; shown: Promise<number> } | null = null;

function shownInstitutions(nowMs: number): Promise<number> {
  if (keptInstitutions && nowMs - keptInstitutions.at < SITE_STATS_TTL_MS) return keptInstitutions.shown;
  const entry = { at: nowMs, shown: rankedInstitutions().then((rows) => rows.length) };
  keptInstitutions = entry;
  entry.shown.catch(() => {
    if (keptInstitutions === entry) keptInstitutions = null;
  });
  return entry.shown;
}

/** The numbers for `period`, at most {@link SITE_STATS_TTL_MS} old. A failed count is not kept. */
export function siteStats(period: StatsPeriod, nowMs: number = Date.now()): Promise<SiteStats> {
  const hit = kept.get(period);
  if (hit && nowMs - hit.at < SITE_STATS_TTL_MS) return hit.stats;
  const stats = computeSiteStats(period, getDb(), new Date(nowMs), shownInstitutions(nowMs));
  const entry = { at: nowMs, stats };
  kept.set(period, entry);
  // A failure must not be served for a minute: the next request counts again.
  stats.catch(() => {
    if (kept.get(period) === entry) kept.delete(period);
  });
  return stats;
}

/** Forgets what was counted: for tests, which change the data under a cache that would still be fresh. */
export function resetSiteStatsCache(): void {
  kept.clear();
  keptInstitutions = null;
}

/** Every period at once, as the banner reads them (`lib/stat-highlights.ts` picks the shortest that reaches a floor). */
export async function allPeriodStats(
  periods: readonly StatsPeriod[],
  nowMs: number = Date.now(),
): Promise<Partial<Record<StatsPeriod, SiteStats>>> {
  const entries = await Promise.all(periods.map(async (p) => [p, await siteStats(p, nowMs)] as const));
  return Object.fromEntries(entries);
}
