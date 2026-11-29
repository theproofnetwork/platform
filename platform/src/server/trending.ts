import { sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { markets, orders, outcomes } from '@/db/schema';
import type { Db } from './ledger';

/**
 * Trending markets, for the home page and `GET /markets?sort=trending` (issue #76).
 *
 * A market trends when many accounts changed their position in it lately. The
 * engine has no fee, so a trade and its reverse cost nothing (the review of
 * #24, issue #28): counting trades or volume would let one account put any
 * market first. So each account counts once, and only by its net change: what
 * it bought minus what it sold in the window, with a NO share counted as a
 * short YES share, since a YES and a NO share together are worth one credit
 * whatever happens. Buying and selling back, or buying YES and then as much
 * NO, nets to nothing and doesn't count at all.
 *
 * - **Window:** the last {@link TRENDING_DAY_HOURS} hours; when fewer than
 *   {@link TRENDING_ENOUGH} open markets moved in them, the last
 *   {@link TRENDING_WEEK_HOURS} (a week). The window is the same for every
 *   list, whatever its filter.
 * - **Ranked by** the accounts whose net change is at least
 *   {@link TRENDING_MIN_SHARES_MICRO}, then by the size of those changes added up.
 * - **Open markets only** (open, before their due date), and only those that
 *   moved: a market nobody moved is not listed at all.
 *
 * It is worked out from `orders` when asked, by `orders_created_idx`, which
 * covers what it reads: the cost grows with the window's trades, not the
 * whole tape. The week is read only when the day had too few markets moving.
 */

/** The short window, in hours. */
export const TRENDING_DAY_HOURS = 24;
/** The long window, in hours, used when too few markets moved in the short one. */
export const TRENDING_WEEK_HOURS = 7 * 24;
/** How many open markets have to move in the short window for it to be used. */
export const TRENDING_ENOUGH = 10;
/** The smallest net change that counts an account: one share. */
export const TRENDING_MIN_SHARES_MICRO = 1_000_000n;

/**
 * Per open market that moved in the last `hours`: `movers`, the accounts whose
 * net position changed by at least {@link TRENDING_MIN_SHARES_MICRO}, and
 * `moved`, those changes in micro-shares added up.
 */
function movedMarkets(hours: number): SQL {
  // A NO share counts as a short YES share: a YES and a NO together are a credit, not a view.
  const exposure = sql`case when ${outcomes.ordinal} = 0 then ${orders.sharesMicro} else -${orders.sharesMicro} end`;
  return sql`select market_id, count(*)::int as movers, sum(abs(net)) as moved
    from (
      select ${orders.marketId} as market_id, sum(${exposure}) as net
      from ${orders}
        inner join ${outcomes} on ${outcomes.id} = ${orders.outcomeId}
        inner join ${markets} on ${markets.id} = ${orders.marketId}
      where ${orders.createdAt} > now() - make_interval(hours => ${hours})
        and ${markets.status} = 'open' and ${markets.dueAt} > now()
      group by ${orders.marketId}, ${orders.accountId}
    ) per_account
    where abs(net) >= ${TRENDING_MIN_SHARES_MICRO.toString()}::bigint
    group by market_id`;
}

/** The window, in hours: the day when at least {@link TRENDING_ENOUGH} open markets moved in it, else the week. */
export async function trendingHours(database: Db): Promise<number> {
  const result = await database.execute<{ n: number }>(
    sql`select count(*)::int as n from (${movedMarkets(TRENDING_DAY_HOURS)} limit ${TRENDING_ENOUGH}) moved`,
  );
  return (result.rows[0]?.n ?? 0) >= TRENDING_ENOUGH ? TRENDING_DAY_HOURS : TRENDING_WEEK_HOURS;
}

/**
 * The join that gives a market list `trending.movers` and `trending.moved`
 * over the last `hours` ({@link trendingHours}). An inner join: a market
 * nobody moved drops out.
 */
export const trendingJoin = (marketId: AnyColumn, hours: number) =>
  sql`inner join (${movedMarkets(hours)}) trending on trending.market_id = ${marketId}`;
