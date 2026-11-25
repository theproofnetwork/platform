import { sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { comments, marketParticipants, orders } from '@/db/schema';
import type { Db, Executor } from './ledger';

/**
 * Who takes part in a market, for the `participants` sort (issue #18, and the
 * review of #24): the accounts that traded on it or commented on it lately.
 * People, not trades or credits: the engine has no fee, so a trade and its
 * reverse cost nothing and could inflate any count of trades or volume at will,
 * while one account counts once however much it does. More accounts need more
 * institutional addresses (F-001).
 */

/** "Lately": an account counts for this many days after its last trade or comment on the market. */
export const PARTICIPANT_DAYS = 7;

/**
 * Counts `accountId` as taking part in `marketId` at `at`, the time of its trade
 * or comment as stored ({@link takenPartAt}), in the transaction that writes it:
 * after the market's row is locked, so the lock order stays market, then
 * account (`engine.ts`, "Lock order").
 */
export async function participate(marketId: string, accountId: string, at: SQL, tx: Executor): Promise<void> {
  await tx
    .insert(marketParticipants)
    .values({ marketId, accountId, lastActiveAt: at })
    .onConflictDoUpdate({
      target: [marketParticipants.marketId, marketParticipants.accountId],
      set: { lastActiveAt: sql`greatest(${marketParticipants.lastActiveAt}, excluded.last_active_at)` },
    });
}

/**
 * The stored time of a trade or a comment: `clock_timestamp()` when it was
 * written, which the app's clock and `now()` are not. {@link recordParticipants}
 * reads the same.
 */
export const takenPartAt = {
  order: (id: string) => sql`(select ${orders.createdAt} from ${orders} where ${orders.id} = ${id})`,
  comment: (id: string) => sql`(select ${comments.createdAt} from ${comments} where ${comments.id} = ${id})`,
};

/**
 * The join that gives a market list `recent_participants.n`: how many accounts
 * took part in each market in the last {@link PARTICIPANT_DAYS} days (absent
 * when none). It reads only those days' rows, by `market_participants_recent_idx`.
 */
export const recentParticipantsJoin = (marketId: AnyColumn) => sql`left join (
    select ${marketParticipants.marketId} as market_id, count(*)::int as n
    from ${marketParticipants}
    where ${marketParticipants.lastActiveAt} > now() - make_interval(days => ${PARTICIPANT_DAYS})
    group by ${marketParticipants.marketId}
  ) recent_participants on recent_participants.market_id = ${marketId}`;

/**
 * Records who took part in every market from its stored trades and comments:
 * for a database from before participants were kept (migration 0005 does the
 * same), or trades and comments written meanwhile by an older app. Safe to run
 * again: it only moves times forward. Returns how many rows it wrote.
 */
export async function recordParticipants(database: Db): Promise<number> {
  const result = await database.execute(sql`
    insert into ${marketParticipants} (market_id, account_id, last_active_at)
    select market_id, account_id, max(created_at) from (
      select ${orders.marketId} as market_id, ${orders.accountId} as account_id, ${orders.createdAt} as created_at
        from ${orders}
      union all
      select ${comments.marketId}, ${comments.accountId}, ${comments.createdAt} from ${comments}
    ) took_part
    group by market_id, account_id
    on conflict (market_id, account_id)
      do update set last_active_at = greatest(${marketParticipants.lastActiveAt}, excluded.last_active_at)`);
  return result.rowCount ?? 0;
}
