import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { user as authUser } from '@/db/auth-schema';
import { accounts, termsAcceptanceHow, termsAcceptances, type Account } from '@/db/schema';
import { handleFrom, handleShapeProblem, isReservedHandle, normaliseHandle } from '@/lib/handles';
import { unitsToMicro } from '@/lib/money';
import { CHECK_MARK_PROBLEM, cleanDisplayName, displayNameProblem, hasCheckMark, PLATFORM_HANDLE } from '@/lib/names';
import { TERMS_VERSION } from '@/lib/terms';
import { ApiError } from './api/errors';
import * as events from './events';
import { refuseDeletedAddress } from './deletion';
import { assertHandleAvailable, isHandleUnavailable } from './handles';
import { institutionFor, markInviteUsed } from './invites';
import { credit, type Db, type Tx } from './ledger';
import { cancelOrdersOfBarred } from './resting-orders';

/**
 * The credits a new trader is granted, in micro-units. A grant is a mint: the one
 * ledger row with no counterparty, besides a deposit. On-chain, the `chain`
 * service mints the same amount (ARCHITECTURE.md, "Currency and ledger").
 */
export function startingBalanceMicro(): bigint {
  const raw = process.env.STARTING_BALANCE_MICRO?.trim();
  return raw ? BigInt(raw) : unitsToMicro(1000);
}

export interface CreateAccountInput {
  handle: string;
  displayName: string;
  userId?: string | null;
  isBot?: boolean;
  /** The institution of the address it signed up with. */
  institution?: string | null;
  /** Defaults to `startingBalanceMicro()`. */
  grantMicro?: bigint;
  /** The terms of use its person agreed to on the way here (`lib/terms.ts`), and how: recorded with the account. */
  terms?: TermsAgreement;
}

/** A version of the terms of use, and how it was agreed to (`terms_acceptances.how`). */
export interface TermsAgreement {
  version: string;
  how: TermsHow;
}

export type TermsHow = (typeof termsAcceptanceHow.enumValues)[number];

export async function createAccount(input: CreateAccountInput, database: Db = getDb()): Promise<Account> {
  const account = await database.transaction(async (tx) => {
    const [row] = await tx
      .insert(accounts)
      .values({
        handle: input.handle,
        displayName: input.displayName,
        userId: input.userId ?? null,
        isBot: input.isBot ?? false,
        institution: input.institution ?? null,
      })
      .returning();
    // After the insert, never before: see `server/handles.ts`. A handle someone changed away from is theirs for 90 days (#360).
    await assertHandleAvailable(tx, row.handle, row.id);
    const grant = input.grantMicro ?? startingBalanceMicro();
    const balanceMicro = await credit(tx, row.id, grant, 'grant');
    const agreed = input.terms ? await recordAgreement(tx, row.id, input.terms) : null;
    return { ...(agreed ?? row), balanceMicro };
  });
  events.log('account.created', { accountId: account.id });
  return account;
}

// Moved to `lib/handles.ts` (#360), where the sign-up form reads it too.
export { handleFrom };

/**
 * Makes `account` the platform's own account (#78): handle `qedmarket`, shown with the official tick
 * (`accounts.is_platform`). One account only: whichever had it before loses it. The seed makes its admin the
 * platform account; in production an operator runs `npm run account:platform`. Whoever else holds the handle (the
 * previous platform account, or someone who signed up with it before it was kept) is renamed in the same
 * transaction (#78's review), to `former-qedmarket-<4 hex>`, so the move never fails on the handle.
 */
export async function setPlatformAccount(account: Account, database: Db = getDb()): Promise<Account> {
  const updated = await database.transaction(async (tx) => {
    await tx.update(accounts).set({ isPlatform: false }).where(eq(accounts.isPlatform, true));
    const [holder] = await tx.select().from(accounts).where(eq(accounts.handle, PLATFORM_HANDLE));
    if (holder && holder.id !== account.id) {
      const handle = `former-${PLATFORM_HANDLE}-${randomSuffix()}`;
      await tx.update(accounts).set({ handle, displayName: handle }).where(eq(accounts.id, holder.id));
      events.log('account.platform_handle_freed', { accountId: holder.id });
    }
    const [row] = await tx
      .update(accounts)
      .set({ isPlatform: true, handle: PLATFORM_HANDLE, displayName: PLATFORM_HANDLE })
      .where(eq(accounts.id, account.id))
      .returning();
    if (account.userId) await tx.update(authUser).set({ name: PLATFORM_HANDLE }).where(eq(authUser.id, account.userId));
    return row;
  });
  await cancelOrdersOfBarred(account.id, database);
  events.log('account.platform', { accountId: account.id });
  return updated;
}

function randomSuffix(): string {
  return randomBytes(2).toString('hex');
}

/**
 * The trader account of a Better Auth user whose address is **confirmed**,
 * created with its starting grant the first time, and with the institution
 * its address is at (`institutionFor`: its invite's, or its domain's); making
 * it marks the invite used (issue #276). Idempotent and safe under
 * concurrency: the unique index on `user_id` decides a race, and the loser
 * reads the winner's row.
 *
 * A user with no name yet (made by email sign-up or a sign-in link) gets a
 * `trader-xxxx` handle, and a real one from the first name it sets
 * (`setDisplayName`).
 *
 * `terms`: the terms of use the person agreed to on the way here, recorded
 * if this makes the account: confirming a sign-up, or a sign-in link that
 * makes one, on pages that say so. An account made any other way starts with
 * none: its person agrees in an agent's flow (`agent-links.ts`,
 * `agent-codes.ts`, which call `acceptTerms`) or on the site (`TermsBanner`).
 */
export async function ensureAccountForUser(
  user: { id: string; name: string; email: string },
  database: Db = getDb(),
  { terms }: { terms?: TermsAgreement } = {},
): Promise<Account> {
  const [existing] = await database.select().from(accounts).where(eq(accounts.userId, user.id));
  if (existing) return existing;

  // The starting grant goes with the account: none for an address whose account was deleted (#360).
  await refuseDeletedAddress(user.email, database);
  const institution = (await institutionFor(user.email, database))?.name ?? null;
  const base = handleFrom(user.name);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const handle = attempt === 0 && base !== 'trader' ? base : `${base.slice(0, 25)}-${randomSuffix()}`;
    try {
      const made = await createAccount(
        {
          handle,
          // A name passing for the platform's account (#78's review) gives way to the handle.
          displayName: (!displayNameProblem(user.name ?? '') && cleanDisplayName(user.name)) || handle,
          userId: user.id,
          institution,
          terms,
        },
        database,
      );
      await markInviteUsed(user.email, made.id, database);
      return made;
    } catch (err) {
      if (!isHandleUnavailable(err)) throw err;
      const [winner] = await database.select().from(accounts).where(eq(accounts.userId, user.id));
      if (winner) return winner;
      // The handle was taken by someone else: try another.
    }
  }
  throw new Error(`could not find a free handle for user ${user.id}`);
}

/**
 * Rename a trader: `accounts.display_name`, and the Better Auth user's
 * `name` with it, so the two never disagree. The handle stays, except for
 * the first name of an account that had none, whose placeholder
 * `trader-xxxx` handle is then made from it, once: from the name, or, with
 * `options.handle`, the one the person chose on the form (#360), which is
 * refused if someone has it (`handle_taken`) rather than made unique with a
 * random suffix. Later changes of the handle are `changeHandle`.
 */
export async function setDisplayName(
  account: Account,
  displayName: string,
  database: Db = getDb(),
  options: { handle?: string } = {},
): Promise<Account> {
  if (hasCheckMark(displayName)) throw new ApiError(400, 'validation_error', CHECK_MARK_PROBLEM);
  // Only the platform's own account may carry its name (#78's review).
  const problem = account.isPlatform ? null : displayNameProblem(displayName);
  if (problem) throw new ApiError(400, 'validation_error', problem);
  const name = cleanDisplayName(displayName);
  if (!name) throw new ApiError(400, 'validation_error', 'a name needs at least one visible character');
  const [before] = account.userId
    ? await database.select({ name: authUser.name }).from(authUser).where(eq(authUser.id, account.userId))
    : [];
  const firstName = !!before && !before.name.trim();
  const chosen = options.handle === undefined ? null : normaliseHandle(options.handle);
  if (chosen !== null) {
    if (!firstName) {
      throw new ApiError(
        400,
        'validation_error',
        'a handle is chosen with the first name; change it at POST /me/handle',
      );
    }
    const problem = handleShapeProblem(chosen);
    if (problem) throw new ApiError(400, 'validation_error', problem);
    if (isReservedHandle(chosen)) throw new ApiError(409, 'handle_taken', 'that handle is taken');
  }
  const base = handleFrom(name);
  for (let attempt = 0; attempt < (chosen === null ? 8 : 1); attempt += 1) {
    const handle =
      chosen ??
      (!firstName || base === 'trader'
        ? account.handle
        : attempt === 0
          ? base
          : `${base.slice(0, 25)}-${randomSuffix()}`);
    try {
      return await database.transaction(async (tx) => {
        const [updated] = await tx
          .update(accounts)
          .set({ displayName: name, handle })
          .where(eq(accounts.id, account.id))
          .returning();
        // After the write, as in `createAccount`: a reserved handle rolls this back.
        if (handle !== account.handle) await assertHandleAvailable(tx, handle, account.id);
        if (account.userId) await tx.update(authUser).set({ name }).where(eq(authUser.id, account.userId));
        return updated;
      });
    } catch (err) {
      // The handle was taken: try another, or, for a chosen one, say so.
      if (!isHandleUnavailable(err) || handle === account.handle) throw err;
      if (chosen !== null) throw new ApiError(409, 'handle_taken', 'that handle is taken');
    }
  }
  throw new Error(`could not find a free handle for account ${account.id}`);
}

/**
 * Record that `account`'s person agreed to a version of the terms of use, and
 * how: a row of `terms_acceptances` and the cache on `accounts`, in one
 * transaction. Agreeing again to a version already recorded adds nothing and
 * keeps the first time. Returns the account as stored.
 */
export async function acceptTerms(account: Account, terms: TermsAgreement, database: Db = getDb()): Promise<Account> {
  return database.transaction((tx) => recordAgreement(tx, account.id, terms));
}

/** A 409 `terms_outdated` unless `version` is the version in force: nobody agrees to a text they were not shown. */
export function requireCurrentTerms(version: string): void {
  if (version !== TERMS_VERSION) {
    throw new ApiError(409, 'terms_outdated', `the terms of use in force are version ${TERMS_VERSION}; read /terms`, {
      currentVersion: TERMS_VERSION,
    });
  }
}

/**
 * The row, if this version has none yet, and the cache set from the row for
 * this version, inside the caller's transaction.
 */
async function recordAgreement(tx: Tx, accountId: string, { version, how }: TermsAgreement): Promise<Account> {
  const [added] = await tx
    .insert(termsAcceptances)
    .values({ accountId, version, how })
    .onConflictDoNothing({ target: [termsAcceptances.accountId, termsAcceptances.version] })
    .returning();
  const [first] = added
    ? [added]
    : await tx
        .select()
        .from(termsAcceptances)
        .where(and(eq(termsAcceptances.accountId, accountId), eq(termsAcceptances.version, version)));
  const [updated] = await tx
    .update(accounts)
    .set({ termsVersion: version, termsAcceptedAt: first.acceptedAt })
    .where(eq(accounts.id, accountId))
    .returning();
  if (added) events.log('terms.accepted', { accountId });
  return updated;
}
