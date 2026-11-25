import { and, eq, or, sql, type AnyColumn } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { getDb } from '@/db';
import { accounts, challenges, comments, markets, submissions, type Account } from '@/db/schema';
import { userPath } from '@/lib/paths';
import type { Db } from './ledger';
import { siteUrl } from './site';

/**
 * Public profiles (issue #18): what anyone may see of an account, for its page
 * (`/users/<handle>`) and `GET /users/{handle}`. Never its balance, positions,
 * trades or institution (F-001); the tape stays anonymous. The house accounts
 * (the treasury and the market makers) are not users.
 *
 * Only an account that has done something in public has a profile: commented,
 * opened a market or a challenge, or submitted a proof, all of which show its
 * handle anyway. Handles come from real names, so a profile for every account
 * would tell anyone whether a named person has signed up (the review of #24).
 * And it shows the day it joined, not the moment.
 */

export function presentUser(a: Account) {
  return {
    handle: a.handle,
    displayName: a.displayName,
    isBot: a.isBot,
    joinedOn: a.createdAt.toISOString().slice(0, 10),
    url: siteUrl(userPath(a.handle)),
  };
}

export type UserView = ReturnType<typeof presentUser>;

/** The account with this handle, or null when there is none, it is a house account, or it has done nothing public. */
export async function findUser(handle: string, database: Db = getDb()): Promise<Account | null> {
  const did = (table: PgTable, account: AnyColumn) =>
    sql`exists (select 1 from ${table} where ${account} = ${accounts.id})`;
  const [row] = await database
    .select()
    .from(accounts)
    .where(
      and(
        eq(accounts.handle, handle),
        eq(accounts.isHouse, false),
        or(
          did(comments, comments.accountId),
          did(markets, markets.createdBy),
          did(challenges, challenges.createdBy),
          did(submissions, submissions.accountId),
        ),
      ),
    );
  return row ?? null;
}
