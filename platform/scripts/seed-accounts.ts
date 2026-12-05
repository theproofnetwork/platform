import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { user } from '@/db/auth-schema';
import { accounts, type Account } from '@/db/schema';
import { ensureAccountForUser, platformAccount } from '@/server/accounts';
import { getAuth } from '@/server/better-auth';
import type { Db } from '@/server/ledger';

/**
 * The seed's people for testing: a plain trader, an admin, and a trader with
 * the problem page's pro layout on (#211). They are
 * ordinary accounts with a password, signed in at `/sign-in` like anyone
 * else; the admin is an admin through its account's `is_admin`, set here straight in the database (`npm run
 * account:admin` does it on a real site, but only for an address at qedmarket.com, #335). Their addresses are not on the institution allowlist, so
 * nobody can sign up as them or mail them a link: they exist only in a
 * database the seed filled.
 */
export const SEED_ACCOUNTS = {
  dev: { email: 'dev@proofexchange.test', name: 'Dev' },
  // The seed also makes it the platform account, @qedmarket (`setPlatformAccount`, #78).
  admin: { email: 'admin@proofexchange.test', name: 'qedmarket' },
  // A trader with the pro layout on (`accounts.proLayout`, #211).
  pro: { email: 'pro@example.com', name: 'Pro' },
} as const;

export type SeedAccountKind = keyof typeof SEED_ACCOUNTS;

/** Creates the account, confirmed, with this password, or resets the password of the existing one. */
export async function upsertSeedAccount(
  kind: SeedAccountKind,
  password: string,
  database: Db = getDb(),
): Promise<Account> {
  const { email, name } = SEED_ACCOUNTS[kind];
  const ctx = await getAuth().$context;
  const hash = await ctx.password.hash(password);
  let [u] = await database.select().from(user).where(eq(user.email, email));
  if (!u) {
    // Inserted directly, as a bot's user is: Better Auth's create hook would refuse an address off the allowlist.
    [u] = await database.insert(user).values({ id: randomUUID(), name, email, emailVerified: true }).returning();
    await ctx.internalAdapter.linkAccount({ providerId: 'credential', accountId: u.id, userId: u.id, password: hash });
  } else {
    await ctx.internalAdapter.updatePassword(u.id, hash);
  }
  if (kind === 'admin') {
    const platform = await platformAccount(database);
    await database.update(accounts).set({ isAdmin: true, userId: u.id }).where(eq(accounts.id, platform.id));
  } else {
    await ensureAccountForUser({ id: u.id, name: u.name, email: u.email }, database);
  }
  const [account] = await database.select().from(accounts).where(eq(accounts.userId, u.id));
  return account;
}
