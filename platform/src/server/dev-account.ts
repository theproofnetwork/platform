import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { user } from '@/db/auth-schema';
import { accounts, type Account } from '@/db/schema';
import { ensureAccountForUser } from './accounts';
import { getAuth } from './better-auth';
import type { Db } from './ledger';

/**
 * A shared admin account for testing, signed in with an email and a password
 * instead of GitHub. Only with `ENABLE_DEV_LOGIN=1`: then Better Auth accepts
 * password sign-in (never sign-up), and this one email gets the `admin` scope.
 * Created by the seed (`npm run db:seed`). Off by default; never turn it on
 * once there are real users.
 */

export const DEV_ACCOUNT_EMAIL = 'dev@proofexchange.test';
export const DEV_ACCOUNT_NAME = 'Dev';

export function devLoginEnabled(): boolean {
  return process.env.ENABLE_DEV_LOGIN === '1';
}

/** Creates the dev user with this password, or resets the password of the existing one. Returns its trader account. */
export async function upsertDevAccount(password: string, database: Db = getDb()): Promise<Account> {
  const ctx = await getAuth().$context;
  const hash = await ctx.password.hash(password);
  let found = await ctx.internalAdapter.findUserByEmail(DEV_ACCOUNT_EMAIL, { includeAccounts: true });
  if (!found) {
    const created = await ctx.internalAdapter.createUser(
      { email: DEV_ACCOUNT_EMAIL, name: DEV_ACCOUNT_NAME, emailVerified: true },
      { method: 'admin' },
    );
    await ctx.internalAdapter.linkAccount({
      providerId: 'credential',
      accountId: created.id,
      userId: created.id,
      password: hash,
    });
    found = await ctx.internalAdapter.findUserByEmail(DEV_ACCOUNT_EMAIL, { includeAccounts: true });
  } else {
    await ctx.internalAdapter.updatePassword(found.user.id, hash);
  }
  if (!found) throw new Error('could not create the dev user');
  const [u] = await database.select().from(user).where(eq(user.id, found.user.id));
  await ensureAccountForUser({ id: u.id, name: u.name, email: u.email }, database);
  const [account] = await database.select().from(accounts).where(eq(accounts.userId, u.id));
  return account;
}
