import { sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { comments, markets, orders, problemParticipants } from '@/db/schema';
import type { Db, Executor } from './ledger';

/**
 * Who takes part in a problem, for the `participants` sort (issue #18, and the
 * review of #24): the accounts that traded on one of its markets or commented
 * on it lately.
 * People, not trades or credits: the engine has no fee, so a trade and its
 * reverse cost nothing and could inflate any count of trades or volume at will,
 * while one account counts once however much it does. More accounts need more
 * institutional addresses (F-001).
 */

/** "Lately": an account counts for this many days after its last trade or comment on the problem. */
export const PARTICIPANT_DAYS = 7;

/**
 * Counts `accountId` as taking part in `problemId` at `at`, the time of its
 * trade or comment as stored ({@link takenPartAt}), in the transaction that
 * writes it, after the account's row: a trade locks its market and account
 * first (`engine.ts`, "Lock order"), a comment its problem and account. The
 * problem's row takes only `FOR KEY SHARE` here.
 */
export async function participate(problemId: string, accountId: string, at: SQL, tx: Executor): Promise<void> {
  await tx
    .insert(problemParticipants)
    .values({ problemId, accountId, lastActiveAt: at })
    .onConflictDoUpdate({
      target: [problemParticipants.problemId, problemParticipants.accountId],
      set: { lastActiveAt: sql`greatest(${problemParticipants.lastActiveAt}, excluded.last_active_at)` },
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
 * took part in each market's problem in the last {@link PARTICIPANT_DAYS} days
 * (absent when none). It reads only those days' rows, by
 * `problem_participants_recent_idx`.
 */
export const recentParticipantsJoin = (problemId: AnyColumn) => sql`left join (
    select ${problemParticipants.problemId} as problem_id, count(*)::int as n
    from ${problemParticipants}
    where ${problemParticipants.lastActiveAt} > now() - make_interval(days => ${PARTICIPANT_DAYS})
    group by ${problemParticipants.problemId}
  ) recent_participants on recent_participants.problem_id = ${problemId}`;

/**
 * Records who took part in every problem from its stored trades and comments:
 * for a database from before participants were kept (migration 0013 does the
 * same), or trades and comments written meanwhile by an older app. Safe to run
 * again: it only moves times forward. Returns how many rows it wrote.
 */
export async function recordParticipants(database: Db): Promise<number> {
  // It reads every trade and comment: past the pool's statement limit (`db/index.ts`) at scale.
  return database.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = 0`);
    const result = await tx.execute(sql`
    insert into ${problemParticipants} (problem_id, account_id, last_active_at)
    select problem_id, account_id, max(created_at) from (
      select ${markets.problemId} as problem_id, ${orders.accountId} as account_id, ${orders.createdAt} as created_at
        from ${orders} join ${markets} on ${markets.id} = ${orders.marketId}
      union all
      select ${comments.problemId}, ${comments.accountId}, ${comments.createdAt} from ${comments}
    ) took_part
    group by problem_id, account_id
    on conflict (problem_id, account_id)
      do update set last_active_at = greatest(${problemParticipants.lastActiveAt}, excluded.last_active_at)`);
    return result.rowCount ?? 0;
  });
}
