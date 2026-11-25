import { asc, gt, inArray, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { markets } from '@/db/schema';
import type { Db } from './ledger';

/**
 * A market's recent activity, for the market sorts `trending`, `recent_volume`
 * and `discussion` (issue #18, `docs/ai-notes/search.md`): its trades,
 * comments or credits traded, counted so that each counts half as much every
 * {@link ACTIVITY_HALF_LIFE_DAYS} days.
 *
 * Kept by forward decay (Cormode et al., ICDE 2009). An event of weight w at
 * time t adds w · 2^((t − L) / h) for a fixed date L, instead of every older
 * event shrinking: the decayed sum now is that sum times 2^(−(now − L) / h), a
 * factor the same for every market, so ordering markets by the stored sum
 * orders them by recent activity, and nothing is ever recomputed. The sum is
 * stored as its natural log, so it can't overflow. `engine.ts` adds each trade
 * and `comments.ts` each comment, in their own transactions;
 * `drizzle/0005_search_links.sql` added up the ones before.
 */

export const ACTIVITY_HALF_LIFE_DAYS = 7;
/** L, 2026-01-01 UTC. Changing it or the half-life means recomputing every market's numbers. */
export const ACTIVITY_LANDMARK_MS = Date.UTC(2026, 0, 1);

const RATE_PER_MS = Math.LN2 / (ACTIVITY_HALF_LIFE_DAYS * 86_400_000);

/** The natural log of one event's weight: ln(w · 2^((t − L) / h)), with a weight below 1 counted as 1. */
export function activityExponent(at: Date, weight = 1): number {
  return Math.log(Math.max(weight, 1)) + (at.getTime() - ACTIVITY_LANDMARK_MS) * RATE_PER_MS;
}

/**
 * `column` with one more event at `at`, of `weight` (1 for a trade or a
 * comment, the credits traded for volume, in micro-units): ln(e^column + e^x),
 * computed as max + ln(1 + e^−|column − x|) so nothing overflows. The
 * difference is capped at 700, where e^−700 is nothing next to 1, because
 * Postgres refuses an `exp` that underflows.
 */
export function withActivity(column: AnyColumn, at: Date, weight = 1): SQL {
  const x = sql`${activityExponent(at, weight)}::float8`;
  return sql`(case when ${column} is null then ${x}
    else greatest(${column}, ${x}) + ln(1 + exp(-least(abs(${column} - ${x}), 700))) end)`;
}

/** Two stored activity numbers added up (`trending`: trades and comments), in SQL; null when both are. */
export function activitySum(a: SQL, b: SQL): SQL {
  return sql`(case when ${a} is null then ${b} when ${b} is null then ${a}
    else greatest(${a}, ${b}) + ln(1 + exp(-least(abs(${a} - ${b}), 700))) end)`;
}

/** How many markets one transaction of {@link rebuildActivity} recomputes. */
export const REBUILD_BATCH = 500;

/**
 * Every market's activity again, from all of `orders` and `comments`: what
 * {@link withActivity} added up one event at a time, and each market's latest
 * comment. For the backfill, the seed (which moves its history into the past),
 * and a changed half-life.
 *
 * A batch of markets at a time, each in a short transaction that locks only
 * its own rows: the app keeps trading and commenting while it runs, and a
 * trade waits at most for one batch, well within the pool's statement limit.
 */
export async function rebuildActivity(database: Db, batch = REBUILD_BATCH): Promise<void> {
  const decay = sql`(extract(epoch from created_at)::float8 * 1000 - ${ACTIVITY_LANDMARK_MS}::float8) * ${RATE_PER_MS}::float8`;
  // Drizzle spreads a JS array into one parameter per element: a list, not an array.
  const inList = (ids: string[]) =>
    sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
  const rebuild = (ids: string[], column: string, events: string, weight: SQL = sql`0`) => sql`
    update ${markets} m set ${sql.identifier(column)} = a.score
    from (
      select market_id, mx + ln(sum(exp(greatest(x - mx, -700)))) as score
      from (select market_id, x, max(x) over (partition by market_id) as mx
            from (select market_id, ${weight} + ${decay} as x from ${sql.identifier(events)}
                  where market_id in (${inList(ids)})) e) w
      group by market_id, mx
    ) a
    where a.market_id = m.id`;
  let after: string | null = null;
  for (;;) {
    const page: { id: string }[] = await database
      .select({ id: markets.id })
      .from(markets)
      .where(after === null ? undefined : gt(markets.id, after))
      .orderBy(asc(markets.id))
      .limit(batch);
    if (page.length === 0) return;
    const ids = page.map((m) => m.id);
    await database.transaction(async (tx) => {
      await tx
        .update(markets)
        .set({ tradingActivity: null, discussionActivity: null, volumeActivity: null, lastCommentAt: null })
        .where(inArray(markets.id, ids));
      await tx.execute(rebuild(ids, 'trading_activity', 'orders'));
      await tx.execute(rebuild(ids, 'discussion_activity', 'comments'));
      await tx.execute(rebuild(ids, 'volume_activity', 'orders', sql`ln(greatest(abs(cost_micro), 1)::float8)`));
      await tx.execute(sql`
        update ${markets} m set last_comment_at = c.latest
        from (select market_id, max(created_at) as latest from comments
              where market_id in (${inList(ids)}) group by market_id) c
        where c.market_id = m.id`);
    });
    if (page.length < batch) return;
    after = ids[ids.length - 1];
  }
}
