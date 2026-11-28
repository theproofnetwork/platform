import { and, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { getDb } from '@/db';
import { accounts, type Account } from '@/db/schema';
import { ApiError } from './api/errors';
import * as events from './events';
import type { Executor } from './ledger';

/**
 * Banning accounts (issue #80). An admin bans an account for malicious
 * activity, with a reason for the record; another admin, or the same one,
 * can lift it.
 *
 * A banned account may only read: `server/auth.ts` refuses its sessions and
 * API keys for every write, and `server/tokens.ts` refuses to mint it a key.
 * What it already did stays: its comments are shown, marked as from a banned
 * account, and its balance, positions and markets are not touched (paying
 * anything back would need the money rules of #16).
 */

export const BAN_REASON_MAX = 1000;

/** Refuse a write by a banned account. */
export function requireNotBanned(account: Pick<Account, 'bannedAt'>): void {
  if (account.bannedAt) {
    throw new ApiError(403, 'account_banned', 'this account is banned: it can read, but not write');
  }
}

export interface BanView {
  handle: string;
  banned: boolean;
  bannedAt: Date | null;
  /** The admin who banned it, by handle; `null` when not banned, or that admin's account is gone. */
  bannedBy: string | null;
  reason: string | null;
}

/** An account an admin may act on, by handle: a trader, never the house or a market's maker. */
async function traderByHandle(handle: string, database: Executor): Promise<Account> {
  const [account] = await database
    .select()
    .from(accounts)
    .where(and(eq(accounts.handle, handle), eq(accounts.isHouse, false)));
  if (!account) throw new ApiError(404, 'not_found', `no account @${handle}`);
  return account;
}

/** The account's ban, for admins: who banned it, when and why. */
export async function findBan(handle: string, database: Executor = getDb()): Promise<BanView> {
  const admin = alias(accounts, 'admin');
  const [row] = await database
    .select({ account: accounts, adminHandle: admin.handle })
    .from(accounts)
    .leftJoin(admin, eq(admin.id, accounts.bannedBy))
    .where(and(eq(accounts.handle, handle), eq(accounts.isHouse, false)));
  if (!row) throw new ApiError(404, 'not_found', `no account @${handle}`);
  return presentBan(row.account, row.adminHandle);
}

function presentBan(account: Account, adminHandle: string | null): BanView {
  const banned = account.bannedAt !== null;
  return {
    handle: account.handle,
    banned,
    bannedAt: account.bannedAt,
    bannedBy: banned ? adminHandle : null,
    reason: account.banReason,
  };
}

/**
 * Ban an account, or, when it is banned already, record the new reason and
 * admin in place of the old. An admin can't ban their own account: they could
 * not lift it again.
 */
export async function banAccount(
  input: { handle: string; reason: string; by: Account },
  database: Executor = getDb(),
  now: Date = new Date(),
): Promise<BanView> {
  const target = await traderByHandle(input.handle, database);
  if (target.id === input.by.id) {
    throw new ApiError(400, 'validation_error', 'you can’t ban your own account');
  }
  const [updated] = await database
    .update(accounts)
    .set({ bannedAt: now, bannedBy: input.by.id, banReason: input.reason })
    .where(eq(accounts.id, target.id))
    .returning();
  // The columns are cleared when it is lifted; the log keeps that it happened.
  events.log('account.banned', { accountId: target.id });
  return presentBan(updated, input.by.handle);
}

/** Lift an account's ban. Idempotent: lifting none is fine. */
export async function liftBan(handle: string, database: Executor = getDb()): Promise<BanView> {
  const target = await traderByHandle(handle, database);
  const [updated] = await database
    .update(accounts)
    .set({ bannedAt: null, bannedBy: null, banReason: null })
    .where(eq(accounts.id, target.id))
    .returning();
  if (target.bannedAt) events.log('account.unbanned', { accountId: target.id });
  return presentBan(updated, null);
}
