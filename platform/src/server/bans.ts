import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { getDb } from '@/db';
import { user } from '@/db/auth-schema';
import { accountBanEvents, accounts, type Account } from '@/db/schema';
import { CONTACT_EMAIL } from '@/lib/contact';
import { renderMail } from '@/lib/mail-html';
import { ApiError } from './api/errors';
import * as events from './events';
import type { Db, Executor } from './ledger';
import { sendMail } from './mail';
import { siteOrigin } from './site';

/**
 * Banning accounts (issue #80). An admin bans an account for malicious
 * activity, with a reason for the record; another admin, or the same one,
 * can lift it. Every ban and lift is kept in `account_ban_events`, with the
 * admin, the reason and the reason it replaced.
 *
 * A banned account may only read: `server/auth.ts` refuses its sessions and
 * API keys for every write, `server/better-auth.ts` its password changes and
 * session revocations, `server/tokens.ts` refuses to mint it a key, and the
 * engine refuses its orders and markets inside the account's lock. What it
 * already did stays: its comments are shown, marked as from a banned account,
 * and its balance, positions and markets are not touched (paying anything
 * back would need the money rules of #16).
 *
 * The person is mailed a notice with the reason and how to object when the
 * ban is set, and a short one when it is lifted (DSA Art. 17).
 */

export const BAN_REASON_MAX = 1000;

/** Refuse a write by a banned account. */
export function requireNotBanned(account: Pick<Account, 'bannedAt'>): void {
  if (account.bannedAt) {
    throw new ApiError(403, 'account_banned', 'this account is banned: it can read, but not write');
  }
}

/** Whether the account is banned now, read afresh. */
export async function isBanned(accountId: string, database: Executor = getDb()): Promise<boolean> {
  const [row] = await database.select({ bannedAt: accounts.bannedAt }).from(accounts).where(eq(accounts.id, accountId));
  return !!row?.bannedAt;
}

/** Whether the trader account of this Better Auth user is banned. `false` when it has none yet. */
export async function isUserBanned(userId: string, database: Executor = getDb()): Promise<boolean> {
  const [row] = await database
    .select({ bannedAt: accounts.bannedAt })
    .from(accounts)
    .where(eq(accounts.userId, userId));
  return !!row?.bannedAt;
}

/** Refuse, before anything is used up, to sign an agent in for a banned person. */
export async function requireUserNotBanned(userId: string, database: Executor = getDb()): Promise<void> {
  if (await isUserBanned(userId, database)) requireNotBanned({ bannedAt: new Date() });
}

export interface BanHistoryEntry {
  action: 'banned' | 'unbanned';
  /** The admin, by handle; `null` when that account is gone. */
  by: string | null;
  reason: string | null;
  previousReason: string | null;
  at: Date;
}

export interface BanView {
  handle: string;
  banned: boolean;
  bannedAt: Date | null;
  /** The admin who banned it, by handle; `null` when not banned, or that admin's account is gone. */
  bannedBy: string | null;
  reason: string | null;
  /** Every ban and lift, the latest first. */
  history: BanHistoryEntry[];
}

/** How many entries of the history `findBan` shows. */
const HISTORY_SHOWN = 50;

/** An account an admin may act on, by handle: a trader, never the house or a market's maker. */
async function traderByHandle(handle: string, database: Executor): Promise<Account> {
  const [account] = await database
    .select()
    .from(accounts)
    .where(and(eq(accounts.handle, handle), eq(accounts.isHouse, false)));
  if (!account) throw new ApiError(404, 'not_found', `no account @${handle}`);
  return account;
}

/** The account's ban, for admins: who banned it, when and why, and every ban and lift before. */
export async function findBan(handle: string, database: Executor = getDb()): Promise<BanView> {
  const admin = alias(accounts, 'admin');
  const [row] = await database
    .select({ account: accounts, adminHandle: admin.handle })
    .from(accounts)
    .leftJoin(admin, eq(admin.id, accounts.bannedBy))
    .where(and(eq(accounts.handle, handle), eq(accounts.isHouse, false)));
  if (!row) throw new ApiError(404, 'not_found', `no account @${handle}`);
  return presentBan(row.account, row.adminHandle, await history(row.account.id, database));
}

async function history(accountId: string, database: Executor): Promise<BanHistoryEntry[]> {
  const actor = alias(accounts, 'actor');
  const rows = await database
    .select({ event: accountBanEvents, by: actor.handle })
    .from(accountBanEvents)
    .leftJoin(actor, eq(actor.id, accountBanEvents.actorId))
    .where(eq(accountBanEvents.accountId, accountId))
    .orderBy(desc(accountBanEvents.createdAt), desc(accountBanEvents.id))
    .limit(HISTORY_SHOWN);
  return rows.map(({ event: e, by }) => ({
    action: e.action,
    by,
    reason: e.reason,
    previousReason: e.previousReason,
    at: e.createdAt,
  }));
}

function presentBan(account: Account, adminHandle: string | null, past: BanHistoryEntry[]): BanView {
  const banned = account.bannedAt !== null;
  return {
    handle: account.handle,
    banned,
    bannedAt: account.bannedAt,
    bannedBy: banned ? adminHandle : null,
    reason: account.banReason,
    history: past,
  };
}

function adminEmails(): string[] {
  return (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Whether an admin other than `except` is not banned: an account whose
 * address is in `ADMIN_EMAILS`, or that holds a live API key with the
 * `admin` scope (`server/auth.ts`, the two ways to be one).
 */
async function anotherAdminLeft(except: string, database: Executor): Promise<boolean> {
  const emails = adminEmails();
  const byEmail = emails.length
    ? sql`lower(u.email) in (${sql.join(
        emails.map((e) => sql`${e}`),
        sql`, `,
      )})`
    : sql`false`;
  const result = await database.execute<{ left: boolean }>(sql`
    select exists (
      select 1 from accounts a
      left join "user" u on u.id = a.user_id
      where a.banned_at is null and not a.is_house and a.id <> ${except}
        and (${byEmail} or exists (
          select 1 from apikey k
          where k.reference_id = a.user_id and k.enabled is not false
            and (k.expires_at is null or k.expires_at > now())
            and k.permissions like '%"admin"%'
        ))
    ) as left`);
  return result.rows[0]?.left === true;
}

/**
 * Lock the admin's and the target's account rows, in id order like every
 * other lock on two accounts, and check again under the lock that the admin
 * isn't banned: two admins banning each other at once can't both succeed.
 */
async function lockPair(tx: Executor, adminId: string, targetId: string): Promise<{ admin: Account; target: Account }> {
  const rows = await tx
    .select()
    .from(accounts)
    .where(inArray(accounts.id, [adminId, targetId]))
    .orderBy(asc(accounts.id))
    .for('update');
  const admin = rows.find((r) => r.id === adminId);
  const target = rows.find((r) => r.id === targetId);
  if (!admin || !target) throw new ApiError(404, 'not_found', 'no such account');
  requireNotBanned(admin);
  return { admin, target };
}

/**
 * Ban an account, or, when it is banned already, record the new reason and
 * admin in its place; the history keeps the old one. An admin can't ban
 * their own account, and no ban may leave no admin who isn't banned: nobody
 * could lift it then.
 */
export async function banAccount(
  input: { handle: string; reason: string; by: Account },
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<BanView> {
  const found = await traderByHandle(input.handle, database);
  if (found.id === input.by.id) {
    throw new ApiError(400, 'validation_error', 'you can’t ban your own account');
  }
  const updated = await database.transaction(async (tx) => {
    const { target } = await lockPair(tx, input.by.id, found.id);
    if (!(await anotherAdminLeft(target.id, tx))) {
      throw new ApiError(409, 'forbidden', 'this ban would leave no admin who isn’t banned');
    }
    const [row] = await tx
      .update(accounts)
      .set({ bannedAt: now, bannedBy: input.by.id, banReason: input.reason })
      .where(eq(accounts.id, target.id))
      .returning();
    await tx.insert(accountBanEvents).values({
      accountId: target.id,
      action: 'banned',
      actorId: input.by.id,
      reason: input.reason,
      previousReason: target.banReason,
      createdAt: now,
    });
    return row;
  });
  events.log('account.banned', { accountId: updated.id });
  // A new reason for a ban in force is a new statement of reasons: mailed too.
  await mailNotice(updated, 'banned', database).catch((err) => console.error('ban notice mail failed', err));
  return presentBan(updated, input.by.handle, await history(updated.id, database));
}

/** Lift an account's ban. Idempotent: lifting none is fine, and records nothing. */
export async function liftBan(
  input: { handle: string; by: Account },
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<BanView> {
  const found = await traderByHandle(input.handle, database);
  const updated = await database.transaction(async (tx) => {
    const { target } = await lockPair(tx, input.by.id, found.id);
    if (!target.bannedAt) return null;
    const [row] = await tx
      .update(accounts)
      .set({ bannedAt: null, bannedBy: null, banReason: null })
      .where(eq(accounts.id, target.id))
      .returning();
    await tx.insert(accountBanEvents).values({
      accountId: target.id,
      action: 'unbanned',
      actorId: input.by.id,
      reason: null,
      previousReason: target.banReason,
      createdAt: now,
    });
    return row;
  });
  if (updated) {
    events.log('account.unbanned', { accountId: updated.id });
    await mailNotice(updated, 'unbanned', database).catch((err) => console.error('ban notice mail failed', err));
  }
  const account = updated ?? (await traderByHandle(input.handle, database));
  return presentBan(account, null, await history(account.id, database));
}

/**
 * The notice to the banned person (DSA Art. 17: the facts, the rule, how to
 * object), or a short one when the ban is lifted. Only to a confirmed
 * address: a bot's is undeliverable.
 */
async function mailNotice(account: Account, how: 'banned' | 'unbanned', database: Executor): Promise<void> {
  const origin = siteOrigin();
  if (!origin || !account.userId) return;
  const [to] = await database
    .select({ email: user.email, verified: user.emailVerified })
    .from(user)
    .where(eq(user.id, account.userId));
  if (!to?.verified) return;
  await sendMail({ to: to.email, replyTo: CONTACT_EMAIL, ...banNotice(origin, account, how) });
}

/** The notice's text (`mailNotice`). */
export function banNotice(siteUrl: string, account: Pick<Account, 'handle' | 'banReason'>, how: 'banned' | 'unbanned') {
  if (how === 'unbanned') {
    return renderMail({
      siteUrl,
      subject: 'Your qedmarket account is no longer banned',
      title: 'Your ban is lifted',
      byline: `@${account.handle}`,
      blocks: [
        {
          kind: 'p',
          text: 'An admin lifted the ban on your account. You can trade, comment, submit proofs and create markets again.',
        },
      ],
      notes: ['You get this because your account was banned on qedmarket.'],
    });
  }
  return renderMail({
    siteUrl,
    subject: 'Your qedmarket account is banned',
    title: 'Your account is banned',
    byline: `@${account.handle}`,
    blocks: [
      {
        kind: 'p',
        text: 'An admin banned your account. You can still sign in and read, but you can no longer trade, comment, submit proofs or create markets or challenges, and no new API keys are made for you. Your balance and positions stay as they are.',
      },
      { kind: 'p', text: 'The reason the admin gave:' },
      { kind: 'quote', text: account.banReason ?? '' },
      {
        kind: 'p',
        text: `The rule: an account used for malicious activity, such as abusive comments, illegal content, or misleading or malicious markets or challenges, can be banned (the terms of use, ${new URL('/terms', siteUrl)}, "What is not allowed" and "Moderation").`,
      },
      {
        kind: 'p',
        text: `To object, reply to this mail (it goes to ${CONTACT_EMAIL}) and say why. A person reads it and answers.`,
      },
    ],
    notes: ['You get this because an admin banned your account on qedmarket.'],
  });
}
