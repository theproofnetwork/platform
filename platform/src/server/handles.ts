import { and, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { accounts, handleHistory, type Account } from '@/db/schema';
import {
  HANDLE_COOLDOWN_DAYS,
  HANDLE_RESERVED_DAYS,
  handleShapeProblem,
  isReservedHandle,
  normaliseHandle,
} from '@/lib/handles';
import { ApiError } from './api/errors';
import { clientIp } from './api/http';
import * as events from './events';
import type { Db, Executor } from './ledger';
import { consume, rateLimitHeaders, type RateLimitConfig } from './ratelimit';

/**
 * Handles (#360): whether one is free, changing one, and finding the account a former one led to.
 *
 * A handle is public, so none of this reveals more than the ranking and the profile pages do. Handles are stored
 * lower-case (`lib/handles.ts`); the unique index `accounts_handle_key` is the authority on who holds one, and
 * `handle_history` on who it is kept for.
 *
 * **The order of the writes is the lock.** A handle is taken by writing it to `accounts` first (a second writer
 * of the same handle waits for the first one's transaction on the unique index, then fails or goes on with the
 * first one's result committed), and only then checking `handle_history` for a reservation by someone else
 * (`assertHandleAvailable`). A check before the write would race: the holder could rename away between the
 * check and the write, leaving the handle reserved for it by the time we take it. Written first, the check always sees
 * every reservation that was committed before the handle became ours.
 */

const DAY_MS = 86_400_000;

/** How the public check answers (`GET /handles/{handle}`). Taken and kept-back handles look the same. */
export type HandleStatus = 'free' | 'taken' | 'invalid';

export interface HandleCheck {
  /** As compared and stored: trimmed and lower-cased. */
  handle: string;
  status: HandleStatus;
  /** Why it is `invalid` (or `taken`, in words a form can show); null when `free`. */
  problem: string | null;
}

/** Whether a handle is held by an account other than `exceptAccountId`: its current one, in any case. */
async function heldByOther(database: Executor, handle: string, exceptAccountId: string | null): Promise<boolean> {
  const rows = await database
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      and(sql`lower(${accounts.handle}) = ${handle}`, exceptAccountId ? ne(accounts.id, exceptAccountId) : undefined),
    )
    .limit(1);
  return rows.length > 0;
}

/** Whether a handle is reserved, still, for an account other than `exceptAccountId`. */
async function reservedForOther(
  database: Executor,
  handle: string,
  exceptAccountId: string | null,
  now: Date,
): Promise<boolean> {
  const rows = await database
    .select({ id: handleHistory.id })
    .from(handleHistory)
    .where(
      and(
        eq(handleHistory.handleLower, handle),
        gt(handleHistory.reservedUntil, now),
        exceptAccountId ? ne(handleHistory.accountId, exceptAccountId) : undefined,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Whether `raw` could be chosen as a handle now, by `forAccountId` (a signed-in person: the handle they changed
 * away from is still theirs to take back) or by anyone (`null`). Held, reserved for someone else and kept back by
 * the platform all answer `taken`, with the same words.
 */
export async function checkHandle(
  raw: string,
  forAccountId: string | null,
  database: Executor = getDb(),
  now = new Date(),
): Promise<HandleCheck> {
  const handle = normaliseHandle(raw);
  const shape = handleShapeProblem(handle);
  if (shape) return { handle, status: 'invalid', problem: shape };
  const taken = { handle, status: 'taken', problem: 'that handle is taken' } as const;
  if (isReservedHandle(handle)) return taken;
  // The holder first, then the reservations (see the note at the top).
  if (await heldByOther(database, handle, forAccountId)) return taken;
  if (await reservedForOther(database, handle, forAccountId, now)) return taken;
  return { handle, status: 'free', problem: null };
}

/** Thrown inside a transaction that took a handle someone else has kept: rolls it back, as a unique violation does. */
export class HandleUnavailableError extends Error {
  constructor(handle: string) {
    super(`the handle ${handle} is taken`);
    this.name = 'HandleUnavailableError';
  }
}

/** Whether `err` says a handle could not be had: held (unique index) or reserved for another account. */
export function isHandleUnavailable(err: unknown): boolean {
  return err instanceof HandleUnavailableError || isUniqueViolation(err);
}

/**
 * Called inside the transaction that has just written `handle` to `accountId`, never before (see the note at the
 * top): throws if another account holds the same handle in another case (an old, mixed-case one: new ones are all
 * lower-case), or has it reserved.
 */
export async function assertHandleAvailable(
  tx: Executor,
  handle: string,
  accountId: string,
  now = new Date(),
): Promise<void> {
  const lower = handle.toLowerCase();
  if (await heldByOther(tx, lower, accountId)) throw new HandleUnavailableError(handle);
  if (await reservedForOther(tx, lower, accountId, now)) throw new HandleUnavailableError(handle);
}

// -- changing a handle ------------------------------------------------------------------------------------

/** Why an account's handle can't be changed, or null. */
export function handleLockedReason(account: Pick<Account, 'isAdmin' | 'isPlatform' | 'isHouse'>): string | null {
  if (account.isHouse) return 'a house account has no handle to change';
  if (account.isPlatform) return 'the platform’s own handle stays';
  if (account.isAdmin) return 'an admin’s handle stays: it is shown with the official tick';
  return null;
}

/** When the account last changed its handle, or null if it never did. */
async function lastChange(database: Executor, accountId: string): Promise<Date | null> {
  const [row] = await database
    .select({ at: handleHistory.changedAt })
    .from(handleHistory)
    .where(eq(handleHistory.accountId, accountId))
    .orderBy(desc(handleHistory.changedAt))
    .limit(1);
  return row?.at ?? null;
}

/** When the account may change its handle next: `null` is now. */
export async function handleChangeableAt(
  account: Pick<Account, 'id'>,
  database: Executor = getDb(),
  now = new Date(),
): Promise<Date | null> {
  const last = await lastChange(database, account.id);
  if (!last) return null;
  const next = new Date(last.getTime() + HANDLE_COOLDOWN_DAYS * DAY_MS);
  return next > now ? next : null;
}

/**
 * Change `account`'s handle to `raw` (#360): the same rules as at the first name (`checkHandle`), once every
 * {@link HANDLE_COOLDOWN_DAYS} days, and never for the platform's account or an admin's. The old handle is
 * reserved for this account for {@link HANDLE_RESERVED_DAYS} days and then sends people to the new one for as
 * long as nobody takes it (`formerHolderOf`). Everything that is stored by account id (sessions, API keys,
 * positions, orders, comments' authors, the ranking) is unchanged; what is stored as text is read through the
 * history (`@mentions`, see `server/comments.ts`).
 *
 * The account's row is locked for the length of the change, so two requests of the same account (a double click)
 * can't both pass the 30-day check; two accounts after one handle are told apart by the unique index.
 */
export async function changeHandle(
  account: Account,
  raw: string,
  database: Db = getDb(),
  now = new Date(),
): Promise<Account> {
  const locked = handleLockedReason(account);
  if (locked) throw new ApiError(403, 'forbidden', locked);

  const handle = normaliseHandle(raw);
  const shape = handleShapeProblem(handle);
  if (shape) throw new ApiError(400, 'validation_error', shape);
  if (isReservedHandle(handle)) throw new ApiError(409, 'handle_taken', 'that handle is taken');

  let updated: Account;
  try {
    updated = await database.transaction(async (tx) => {
      const [current] = await tx.select().from(accounts).where(eq(accounts.id, account.id)).for('update');
      if (!current) throw new ApiError(404, 'not_found', 'no such account');
      // The row as it is now, not as the request's principal read it a moment ago.
      const stillLocked = handleLockedReason(current);
      if (stillLocked) throw new ApiError(403, 'forbidden', stillLocked);
      if (current.handle === handle) throw new ApiError(400, 'validation_error', 'that is already your handle');

      const availableAt = await handleChangeableAt(current, tx, now);
      if (availableAt) {
        throw new ApiError(
          409,
          'handle_cooldown',
          `a handle can be changed once in ${HANDLE_COOLDOWN_DAYS} days; again from ${availableAt.toISOString()}`,
          { availableAt: availableAt.toISOString() },
        );
      }

      // Written first: a second account after the same handle waits here, and the check below then sees what the
      // first one did.
      const [row] = await tx.update(accounts).set({ handle }).where(eq(accounts.id, current.id)).returning();
      await assertHandleAvailable(tx, handle, current.id, now);
      await tx.insert(handleHistory).values({
        handleLower: current.handle.toLowerCase(),
        accountId: current.id,
        changedAt: now,
        reservedUntil: new Date(now.getTime() + HANDLE_RESERVED_DAYS * DAY_MS),
      });
      return row;
    });
  } catch (err) {
    if (isHandleUnavailable(err)) throw new ApiError(409, 'handle_taken', 'that handle is taken');
    throw err;
  }
  events.log('account.handle_changed', { accountId: account.id });
  return updated;
}

// -- former handles --------------------------------------------------------------------------------------

/** The account a handle that is nobody's now belonged to, by its current handle. */
export interface FormerHolder {
  accountId: string;
  handle: string;
}

/**
 * The account whose former handle `raw` is, if no account holds it now; the newest one if it has been several
 * accounts' (a handle freed after its 90 days, taken, and changed again). `null` for a handle somebody holds, which
 * is theirs whatever its history, and for one that never was anyone's. House accounts never have one.
 */
export async function formerHolderOf(raw: string, database: Executor = getDb()): Promise<FormerHolder | null> {
  const handle = raw.toLowerCase();
  // Held first (see the note at the top): a renamed account's handle is written in the same transaction as its
  // history row, so a handle that nobody holds and has a row is one whose account has moved on.
  if (await heldByOther(database, handle, null)) return null;
  const [row] = await database
    .select({ accountId: accounts.id, handle: accounts.handle })
    .from(handleHistory)
    .innerJoin(accounts, eq(accounts.id, handleHistory.accountId))
    .where(and(eq(handleHistory.handleLower, handle), eq(accounts.isHouse, false)))
    .orderBy(desc(handleHistory.changedAt), desc(handleHistory.id))
    .limit(1);
  return row ?? null;
}

/**
 * The accounts that `names` (lower-case, as typed after an `@`) are the former handles of, for the ones nobody holds
 * now: name → account id. One query, for a page of comments. Where a name was several accounts' over time, the
 * newest's.
 */
export async function formerHoldersOf(names: string[], database: Executor = getDb()): Promise<Map<string, string>> {
  if (names.length === 0) return new Map();
  const rows = await database
    .select({ handle: handleHistory.handleLower, accountId: handleHistory.accountId })
    .from(handleHistory)
    .innerJoin(accounts, eq(accounts.id, handleHistory.accountId))
    .where(
      and(
        inArray(handleHistory.handleLower, names),
        eq(accounts.isHouse, false),
        // Held now: the holder's, not a former one's.
        sql`not exists (select 1 from accounts a where lower(a.handle) = ${handleHistory.handleLower})`,
      ),
    )
    .orderBy(desc(handleHistory.changedAt), desc(handleHistory.id));
  const out = new Map<string, string>();
  for (const r of rows) if (!out.has(r.handle)) out.set(r.handle, r.accountId);
  return out;
}

/** What `GET /me` and the account page say about changing the handle: whether now, if not when, and why not. */
export async function handleChangeState(
  account: Pick<Account, 'id' | 'isAdmin' | 'isPlatform' | 'isHouse'>,
  database: Executor = getDb(),
  now = new Date(),
): Promise<{ allowed: boolean; availableAt: Date | null; reason: string | null }> {
  const locked = handleLockedReason(account);
  if (locked) return { allowed: false, availableAt: null, reason: locked };
  const availableAt = await handleChangeableAt(account, database, now);
  return availableAt
    ? {
        allowed: false,
        availableAt,
        reason: `a handle can be changed once in ${HANDLE_COOLDOWN_DAYS} days`,
      }
    : { allowed: true, availableAt: null, reason: null };
}

// -- the public check -------------------------------------------------------------------------------------

/**
 * What an anonymous client may ask of `GET /handles/{handle}`: 30 at once, then one a second, per IP. A person typing
 * a handle sends one request per pause (the form waits 400 ms), so this is far more than typing needs and little for
 * going through the handle space.
 */
export const HANDLE_CHECK_BUDGET: RateLimitConfig = { burst: 30, perSecond: 1 };

/** Take one check from the client's bucket (`Cf-Connecting-Ip`, read by `clientIp` only), or a 429. */
export async function spendHandleCheck(req: Request): Promise<void> {
  const budget = await consume(`handle-check:${clientIp(req) ?? 'unknown'}`, HANDLE_CHECK_BUDGET);
  if (!budget.allowed) {
    throw new ApiError(
      429,
      'rate_limited',
      'too many handle checks; try again in a moment',
      { retryAfterSeconds: budget.retryAfterSeconds },
      rateLimitHeaders(budget),
    );
  }
}
