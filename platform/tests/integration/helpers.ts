import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { accounts, problems } from '@/db/schema';
import { createAccount } from '@/server/accounts';

export const db = getDb();

export const STARTING_MICRO = 1_000_000_000n; // 1000 credits

export async function resetDatabase(): Promise<void> {
  await db.execute(sql`
    truncate table
      events, rate_limit_buckets, comment_mentions, comments, check_jobs, submissions, ledger_entries, positions, orders,
      liquidity, outcomes, markets, problems, accounts,
      apikey, session, account, verification, "user"
    restart identity cascade
  `);
}

export async function closePool(): Promise<void> {
  await getPool()
    .end()
    .catch(() => {});
}

export async function makeTrader(handle: string, grantMicro = STARTING_MICRO) {
  return createAccount({ handle, displayName: handle, grantMicro }, db);
}

export async function makeProblem(slug: string, status: 'validating' | 'valid' | 'invalid' = 'valid') {
  const statement = `theorem ${slug} : True`;
  const [row] = await db
    .insert(problems)
    .values({
      slug,
      title: slug,
      resolver: 'lean',
      resolverImage: 'proofexchange-resolver-lean:test',
      statement,
      statementSha256: createHash('sha256').update(statement).digest('hex'),
      status,
    })
    .returning();
  return row;
}

/** Sum of every balance, makers included. Equals everything ever granted. */
export async function totalBalance(): Promise<bigint> {
  const [row] = await db.select({ total: sql<string>`coalesce(sum(${accounts.balanceMicro}), 0)` }).from(accounts);
  return BigInt(row.total);
}

export async function balanceOf(accountId: string): Promise<bigint> {
  const [row] = await db
    .select()
    .from(accounts)
    .where(sql`${accounts.id} = ${accountId}`);
  return row.balanceMicro;
}
