import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { user as authUser } from '@/db/auth-schema';
import { accounts, type Account } from '@/db/schema';
import {
  isStaffAddress,
  MARKET_OPENING_BARRED_MESSAGE,
  marketOpeningBarred,
  STAFF_EMAIL_DOMAIN,
  TRADING_BARRED_MESSAGE,
  tradingBarred,
} from '@/lib/staff';
import { ApiError } from './api/errors';
import * as events from './events';
import type { Db, Executor } from './ledger';
import { cancelOrdersOfBarred } from './resting-orders';

/** Whether an account shows the official tick: the platform account (#78) and every admin. For selects on `accounts`. */
export const officialAccount = sql<boolean>`(${accounts.isPlatform} or ${accounts.isAdmin})`;

/**
 * Admins are accounts with `is_admin` (it used to be a list of addresses in the `ADMIN_EMAILS` setting, which needed
 * a deploy to change). A signed-in session of an admin gets the `admin` scope (`server/auth.ts`), and an admin shows
 * the official tick, as the platform account does. Only operators make one, against the database:
 * `npm run account:admin -- --handle <handle> [--revoke]`. Nothing in the API sets it.
 *
 * Only a person at qedmarket.com becomes one (#335): the account's address must be confirmed and end in
 * `@qedmarket.com`. Revoking is always allowed. An admin's account doesn't trade or open markets, and isn't on the
 * ranking (`lib/staff.ts`).
 */
export async function setAdmin(account: Account, admin: boolean, database: Db = getDb()): Promise<Account> {
  if (admin) {
    const [who] = account.userId
      ? await database
          .select({ email: authUser.email, confirmed: authUser.emailVerified })
          .from(authUser)
          .where(eq(authUser.id, account.userId))
      : [];
    if (!who || !isStaffAddress(who.email)) {
      throw new Error(`@${account.handle} has no address at ${STAFF_EMAIL_DOMAIN}: only people there can be admins`);
    }
    if (!who.confirmed) throw new Error(`@${account.handle}'s address at ${STAFF_EMAIL_DOMAIN} isn't confirmed yet`);
  }
  const [row] = await database.update(accounts).set({ isAdmin: admin }).where(eq(accounts.id, account.id)).returning();
  events.log(admin ? 'account.admin' : 'account.admin_revoked', { accountId: account.id });
  // An admin's account does not trade: its open limit orders are cancelled, the funds on hold given back (#219).
  if (admin) await cancelOrdersOfBarred(account.id, database);
  return row;
}

/**
 * Refuse trades by official accounts (#335). The API asks first, before
 * anything is read; the engine asks again under the account's lock (`admin_cannot_trade`).
 */
export function requireCanTrade(account: Pick<Account, 'isAdmin' | 'isPlatform'>): void {
  if (tradingBarred(account)) throw new ApiError(403, 'admin_cannot_trade', TRADING_BARRED_MESSAGE);
}

export function requireCanOpenMarket(account: Pick<Account, 'isAdmin' | 'isPlatform'>): void {
  if (marketOpeningBarred(account)) throw new ApiError(403, 'admin_cannot_trade', MARKET_OPENING_BARRED_MESSAGE);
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
