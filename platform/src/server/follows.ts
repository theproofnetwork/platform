import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { follows } from '@/db/schema';
import type { Db } from './ledger';

/**
 * Following a market: a preference for the home page's "Following" section,
 * never market state. Both calls are idempotent.
 */
export async function follow(accountId: string, marketId: string, database: Db = getDb()): Promise<void> {
  await database.insert(follows).values({ accountId, marketId }).onConflictDoNothing();
}

export async function unfollow(accountId: string, marketId: string, database: Db = getDb()): Promise<void> {
  await database.delete(follows).where(and(eq(follows.accountId, accountId), eq(follows.marketId, marketId)));
}
