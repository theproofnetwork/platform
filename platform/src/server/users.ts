import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { accounts, type Account } from '@/db/schema';
import { userPath } from '@/lib/paths';
import type { Db } from './ledger';
import { siteUrl } from './site';

/**
 * Public profiles (issue #18): what anyone may see of an account, for its page
 * (`/users/<handle>`) and `GET /users/{handle}`. Never its balance, positions,
 * trades or institution (F-001); the tape stays anonymous. The house accounts
 * (the treasury and the market makers) are not users.
 */

export function presentUser(a: Account) {
  return {
    handle: a.handle,
    displayName: a.displayName,
    isBot: a.isBot,
    createdAt: a.createdAt,
    url: siteUrl(userPath(a.handle)),
  };
}

export type UserView = ReturnType<typeof presentUser>;

/** The account with this handle, or null when there is none or it is a house account. */
export async function findUser(handle: string, database: Db = getDb()): Promise<Account | null> {
  const [row] = await database
    .select()
    .from(accounts)
    .where(and(eq(accounts.handle, handle), eq(accounts.isHouse, false)));
  return row ?? null;
}
