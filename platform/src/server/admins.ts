import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { user as authUser } from '@/db/auth-schema';
import { accounts, type Account } from '@/db/schema';
import * as events from './events';
import type { Db, Executor } from './ledger';

/** Whether an account shows the official tick: the platform account (#78) and every admin. For selects on `accounts`. */
export const officialAccount = sql<boolean>`(${accounts.isPlatform} or ${accounts.isAdmin})`;

/**
 * Admins are accounts with `is_admin` (it used to be a list of addresses in the `ADMIN_EMAILS` setting, which needed
 * a deploy to change). A signed-in session of an admin gets the `admin` scope (`server/auth.ts`), and an admin shows
 * the official tick, as the platform account does. Only operators make one, against the database:
 * `npm run account:admin -- --handle <handle> [--revoke]`. Nothing in the API sets it.
 */
export async function setAdmin(account: Account, admin: boolean, database: Db = getDb()): Promise<Account> {
  const [row] = await database.update(accounts).set({ isAdmin: admin }).where(eq(accounts.id, account.id)).returning();
  events.log(admin ? 'account.admin' : 'account.admin_revoked', { accountId: account.id });
  return row;
}

/**
 * Where operator alarms go: the confirmed addresses of the admins who aren't banned. Read when an alarm is raised,
 * so a new admin gets them without a deploy.
 */
export async function adminAddresses(database: Executor = getDb()): Promise<string[]> {
  const rows = await database
    .select({ email: authUser.email })
    .from(accounts)
    .innerJoin(authUser, eq(authUser.id, accounts.userId))
    .where(
      and(
        eq(accounts.isAdmin, true),
        isNull(accounts.bannedAt),
        eq(authUser.emailVerified, true),
        isNotNull(authUser.email),
      ),
    );
  return [...new Set(rows.map((r) => r.email.trim()).filter(Boolean))].sort();
}
