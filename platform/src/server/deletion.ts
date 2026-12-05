import { createHmac } from 'node:crypto';
import { and, eq, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { apikey, session, user as authUser, verification } from '@/db/auth-schema';
import {
  accounts,
  agentCodes,
  agentLinks,
  deletedEmails,
  follows,
  handleHistory,
  invites,
  rateLimitBuckets,
  type Account,
} from '@/db/schema';
import { ADDRESS_USED_MESSAGE, DELETED_NAME, DELETION_GRACE_DAYS, tombstoneHandle } from '@/lib/deleted-accounts';
import { normaliseHandle } from '@/lib/handles';
import { normalizeEmail } from '@/lib/email-address';
import { ApiError } from './api/errors';
import * as events from './events';
import { clearProfileLinks } from './profile-links';
import type { Db, Executor } from './ledger';
import { cancelOrdersOfBarred } from './resting-orders';

/**
 * Deleting an account (#360). **The row is never removed; it becomes a tombstone.** Ledger entries, orders, positions,
 * comments, proofs and markets keep pointing at it, so the money still adds up (invariants 2, 3 and 11): a deletion
 * moves no money, sells nothing and burns nothing. The cash and the open positions stay on the tombstone, frozen;
 * what a market pays it when it resolves is credited as before. That play money is out of circulation for good.
 *
 * Two steps, 7 days apart:
 *
 * 1. {@link requestDeletion}: the person types their handle. The account is disabled at once: every session and API
 *    key is ended and nobody can act as it. Signing in again within the 7 days cancels the deletion
 *    ({@link cancelDeletionOfUser}, from the session hook in `better-auth.ts`). Nothing public changes yet.
 * 2. {@link completeDueDeletions}, from the daily cron (`worker.ts`, `npm run accounts:complete-deletions`): the
 *    tombstone ({@link completeDeletion}). Handle `deleted-<short id>`, name "Deleted user", institution, profile
 *    links, mail settings and follows cleared, former handles and invites dropped, and the Better Auth user with
 *    its sessions, credentials, mailed codes and keys deleted. The account is then off the ranking, the search and the
 *    boards (`deleted_at is null` there) and `/u/<handle>` says it was deleted.
 *
 * Kept: a keyed hash of the address (`deleted_emails`), so the address can't sign up again for a second starting grant.
 */

/** A deletion runs these many days after it was asked for. */
const GRACE_MS = DELETION_GRACE_DAYS * 86_400_000;

// -- the address, kept as a hash ----------------------------------------------------------------------------

const DEV_SECRET = 'development-only-deleted-email-secret';

/**
 * The key that makes the kept hashes useless to anyone who only has the database: `DELETED_EMAIL_SECRET` (a
 * Workers secret, `PRODUCTION.md`). A fixed one outside production, so tests and development need no setup; none in
 * production unless set, and then deleting is refused rather than done without it.
 */
function secret(): string | null {
  const set = process.env.DELETED_EMAIL_SECRET?.trim();
  if (set) return set;
  return process.env.NODE_ENV === 'production' ? null : DEV_SECRET;
}

/**
 * HMAC-SHA256 of the address as `normalizeEmail` spells it (trimmed, lower case), hex; `null` when there is no key
 * (production without `DELETED_EMAIL_SECRET`). A keyed hash, not a plain one: addresses at institutions are
 * guessable, and a plain hash of a guessable value is the value.
 */
export function emailHash(email: string): string | null {
  const key = secret();
  return key === null ? null : createHmac('sha256', key).update(normalizeEmail(email)).digest('hex');
}

/** Whether an account that had this address was deleted. Without a key nothing was ever deleted, so: no. */
export async function isAddressDeleted(email: string, database: Executor = getDb()): Promise<boolean> {
  const hash = emailHash(email);
  if (hash === null) return false;
  const rows = await database
    .select({ hash: deletedEmails.emailHash })
    .from(deletedEmails)
    .where(eq(deletedEmails.emailHash, hash))
    .limit(1);
  return rows.length > 0;
}

/**
 * Refuses an address that belonged to a deleted account (422 `address_used`): deleting an account and signing up
 * again would be a second starting grant (#360). Called where an address is first let in (`startOnboarding`, a sign-in
 * link, an agent's code, and Better Auth's `user.create` hook as the last word), and before an account and its
 * grant are made (`ensureAccountForUser`). It tells whoever asks for the address that it was used: the owner chose
 * a plain "this address was used" over restoring the account.
 */
export async function refuseDeletedAddress(email: string, database: Executor = getDb()): Promise<void> {
  if (await isAddressDeleted(email, database)) throw new ApiError(422, 'address_used', ADDRESS_USED_MESSAGE);
}

// -- asking ----------------------------------------------------------------------------------------------

/** Why an account can't be deleted by its person, or null: the platform's own, an admin's, the house's, an agent's. */
export function deletionRefusedReason(
  account: Pick<Account, 'isAdmin' | 'isPlatform' | 'isHouse' | 'userId' | 'deletedAt'>,
): string | null {
  if (account.deletedAt) return 'this account is already deleted';
  if (account.isHouse) return 'a house account cannot be deleted';
  if (account.isPlatform) return 'the platform’s own account cannot be deleted';
  if (account.isAdmin) return 'an admin’s account cannot be deleted; an admin is made a plain account first';
  if (!account.userId) return 'this account has no sign-in to delete';
  return null;
}

export interface DeletionRequest {
  requestedAt: Date;
  /** When the daily job may turn the account into a tombstone; signing in before then cancels it. */
  deletesAt: Date;
}

/**
 * The person asks to delete `account`, by typing its handle (`typedHandle`, as the form's field has it). Disables it
 * at once: every browser session and API key, and the agent codes and links that could make one, are ended. The
 * account itself is unchanged apart from `deletion_requested_at`, until the grace is over and
 * {@link completeDeletion} runs. Asking again while it is pending changes nothing (the first time stands).
 *
 * Refused without a key for the address hashes (production without `DELETED_EMAIL_SECRET`): a deletion that could not be
 * completed with its hash must not be started.
 */
export async function requestDeletion(
  account: Account,
  typedHandle: string,
  database: Db = getDb(),
  now = new Date(),
): Promise<DeletionRequest> {
  const refused = deletionRefusedReason(account);
  if (refused) throw new ApiError(403, 'forbidden', refused);
  if (normaliseHandle(typedHandle) !== account.handle) {
    throw new ApiError(400, 'validation_error', `type your handle, @${account.handle}, to confirm`);
  }
  if (secret() === null) {
    throw new ApiError(503, 'deletion_unavailable', 'deleting accounts is not set up on this site yet');
  }
  const userId = account.userId!;
  const requestedAt = await database.transaction(async (tx) => {
    // Locked, as `changeHandle` does, so that asking twice at once is one request.
    const [row] = await tx.select().from(accounts).where(eq(accounts.id, account.id)).for('update');
    if (!row || row.deletedAt) throw new ApiError(404, 'not_found', 'no such account');
    const stillRefused = deletionRefusedReason(row);
    if (stillRefused) throw new ApiError(403, 'forbidden', stillRefused);
    const at = row.deletionRequestedAt ?? now;
    if (!row.deletionRequestedAt) {
      await tx.update(accounts).set({ deletionRequestedAt: at }).where(eq(accounts.id, row.id));
    }
    await endAccess(tx, userId);
    return at;
  });
  events.log('account.deletion_requested', { accountId: account.id });
  // An account on its way out trades no more: its open limit orders are cancelled, the funds on hold given back (#219).
  await cancelOrdersOfBarred(account.id, database);
  return { requestedAt, deletesAt: new Date(requestedAt.getTime() + GRACE_MS) };
}

/** Every way back in for a Better Auth user: its sessions, its API keys, and the codes and links an agent could trade in. */
export async function endAccess(tx: Executor, userId: string): Promise<void> {
  await tx.delete(session).where(eq(session.userId, userId));
  await tx.delete(apikey).where(eq(apikey.referenceId, userId));
  await tx.delete(agentCodes).where(eq(agentCodes.userId, userId));
  await tx.delete(agentLinks).where(eq(agentLinks.userId, userId));
}

/**
 * Signing in again within the 7 days cancels a deletion (called when Better Auth makes a session, `better-auth.ts`):
 * clears the request. The sessions and API keys it ended stay ended: a key is made again on `/account`. Returns
 * whether there was a deletion to cancel.
 */
export async function cancelDeletionOfUser(userId: string, database: Executor = getDb()): Promise<boolean> {
  const [row] = await database
    .update(accounts)
    .set({ deletionRequestedAt: null })
    .where(and(eq(accounts.userId, userId), isNotNull(accounts.deletionRequestedAt), isNull(accounts.deletedAt)))
    .returning({ id: accounts.id });
  if (row) events.log('account.deletion_cancelled', { accountId: row.id });
  return !!row;
}

// -- completing --------------------------------------------------------------------------------------------

/**
 * Turns an account whose 7 days are over (`force`: whatever the time, for the seed and tests) into a tombstone, in
 * one transaction, so a failure leaves it as it was and the next run tries again. Returns whether it did.
 * Money is not touched: only `accounts`' own columns that are personal, and what hangs off the person, not the account.
 */
export async function completeDeletion(
  accountId: string,
  database: Db = getDb(),
  now = new Date(),
  { force = false }: { force?: boolean } = {},
): Promise<boolean> {
  const done = await database.transaction(async (tx) => {
    const [row] = await tx.select().from(accounts).where(eq(accounts.id, accountId)).for('update');
    if (!row || row.deletedAt || !row.deletionRequestedAt) return false;
    if (!force && row.deletionRequestedAt.getTime() + GRACE_MS > now.getTime()) return false;
    // Never these, whatever was asked (an admin may have been made one since).
    if (row.isHouse || row.isPlatform || row.isAdmin) return false;

    const userId = row.userId;
    const [person] = userId ? await tx.select().from(authUser).where(eq(authUser.id, userId)) : [];
    if (person) {
      const hash = emailHash(person.email);
      if (hash === null) throw new Error('DELETED_EMAIL_SECRET is not set: the address cannot be kept as a hash');
      await tx.insert(deletedEmails).values({ emailHash: hash, deletedAt: now }).onConflictDoNothing();
      // The address in every place it is kept as text: invites, and the codes and links Better Auth mailed to it.
      await tx.delete(invites).where(or(eq(invites.email, normalizeEmail(person.email)), eq(invites.usedBy, row.id)));
      await tx.delete(verification).where(sql`strpos(${verification.identifier}, ${normalizeEmail(person.email)}) > 0`);
      // The mail budgets are kept by address (`signup-mail:`, `agent-code-mail:`, `auth-mail:`).
      const address = normalizeEmail(person.email);
      await tx
        .delete(rateLimitBuckets)
        .where(
          inArray(rateLimitBuckets.key, [
            `signup-mail:${address}`,
            `agent-code-mail:${address}`,
            `auth-mail:${address}`,
          ]),
        );
    }
    // Clear the link first: the user's own deletion sets it to null anyway (`on delete set null`), so a tombstone
    // never points at a user, whether or not there was one.
    const handle = await freeTombstoneHandle(tx, row.id);
    await tx
      .update(accounts)
      .set({
        handle,
        displayName: DELETED_NAME,
        institution: null,
        showInstitution: false,
        mentionMailOptIn: false,
        marketMailOptIn: false,
        proLayout: false,
        userId: null,
        deletedAt: now,
      })
      .where(eq(accounts.id, row.id));
    if (userId) {
      await tx.delete(apikey).where(eq(apikey.referenceId, userId));
      // Sessions, credentials, agent codes and links go with the user (`on delete cascade`).
      await tx.delete(authUser).where(eq(authUser.id, userId));
    }
    // A former handle is personal data: it would lead from the old name to the tombstone.
    await tx.delete(handleHistory).where(eq(handleHistory.accountId, row.id));
    await tx.delete(follows).where(eq(follows.accountId, row.id));
    // The links (#371) are what the person wrote about themselves: none outlives them.
    await clearProfileLinks(row.id, tx);
    return true;
  });
  if (done) events.log('account.deleted', { accountId });
  return done;
}

/** `deleted-<8 hex of the id>`, or longer if, against all odds, another account has it. */
async function freeTombstoneHandle(tx: Executor, accountId: string): Promise<string> {
  for (const length of [8, 12, 20]) {
    const handle = tombstoneHandle(accountId, length);
    const [taken] = await tx.select({ id: accounts.id }).from(accounts).where(eq(accounts.handle, handle)).limit(1);
    if (!taken || taken.id === accountId) return handle;
  }
  return tombstoneHandle(accountId, 32);
}

/**
 * Completes every deletion whose 7 days are over; what the daily cron runs (`worker.ts`). One that fails is logged and
 * left for the next run, the others go on. Returns how many were completed.
 */
export async function completeDueDeletions(
  { now = new Date() }: { now?: Date } = {},
  database: Db = getDb(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - GRACE_MS);
  const due = await database
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(isNull(accounts.deletedAt), lte(accounts.deletionRequestedAt, cutoff)));
  let completed = 0;
  for (const { id } of due) {
    try {
      if (await completeDeletion(id, database, now)) completed += 1;
    } catch (err) {
      console.error(`[deletion] account ${id} could not be completed`, err);
    }
  }
  return completed;
}
