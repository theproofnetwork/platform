import { randomBytes } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { user as authUser } from '@/db/auth-schema';
import { accounts, type Account } from '@/db/schema';
import { unitsToMicro } from '@/lib/money';
import { cleanDisplayName } from '@/lib/names';
import { ApiError } from './api/errors';
import * as events from './events';
import { institutionForEmail } from './institution-domains';
import { credit, type Db } from './ledger';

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
  /** The version of the terms of use its person agreed to by signing up (`lib/terms.ts`), recorded with the time. */
  termsVersion?: string | null;
}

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
        ...(input.termsVersion ? { termsVersion: input.termsVersion, termsAcceptedAt: new Date() } : {}),
      })
      .returning();
    const grant = input.grantMicro ?? startingBalanceMicro();
    const balanceMicro = await credit(tx, row.id, grant, 'grant');
    return { ...row, balanceMicro };
  });
  events.log('account.created', { accountId: account.id });
  return account;
}

/**
 * A handle from a name: lower case, `a-z0-9-`, at most 30 characters, or
 * `trader` when the name gives fewer than 3 usable characters. Never from
 * the email: a handle is public, and an address's local part is often the
 * person's full name at their institution.
 */
export function handleFrom(name: string | null | undefined): string {
  const fromName = (name ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/, '');
  const base = fromName.length >= 3 ? fromName : 'trader';
  return base === 'house' ? 'house-trader' : base;
}

function randomSuffix(): string {
  return randomBytes(2).toString('hex');
}

/**
 * The trader account of a Better Auth user whose address is **confirmed**,
 * created with its starting grant the first time, and with the institution
 * its address is at (`institutionForEmail`). Idempotent and safe under
 * concurrency: the unique index on `user_id` decides a race, and the loser
 * reads the winner's row.
 *
 * A user with no name yet (made by email sign-up or a sign-in link) gets a
 * `trader-xxxx` handle, and a real one from the first name it sets
 * (`setDisplayName`).
 *
 * `termsVersion`: the terms of use the person agreed to on the way here,
 * stored if this makes the account. Only email sign-up passes it, since only
 * its form says that signing up is agreeing (`/sign-up`). An account made any
 * other way has none, and its person is asked on the site (`TermsBanner`).
 */
export async function ensureAccountForUser(
  user: { id: string; name: string; email: string },
  database: Db = getDb(),
  { termsVersion }: { termsVersion?: string } = {},
): Promise<Account> {
  const [existing] = await database.select().from(accounts).where(eq(accounts.userId, user.id));
  if (existing) return existing;

  const institution = institutionForEmail(user.email)?.name ?? null;
  const base = handleFrom(user.name);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const handle = attempt === 0 && base !== 'trader' ? base : `${base.slice(0, 25)}-${randomSuffix()}`;
    try {
      return await createAccount(
        { handle, displayName: cleanDisplayName(user.name) || handle, userId: user.id, institution, termsVersion },
        database,
      );
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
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
 * `trader-xxxx` handle is then made from it, once.
 */
export async function setDisplayName(account: Account, displayName: string, database: Db = getDb()): Promise<Account> {
  const name = cleanDisplayName(displayName);
  if (!name) throw new ApiError(400, 'validation_error', 'a name needs at least one visible character');
  const [before] = account.userId
    ? await database.select({ name: authUser.name }).from(authUser).where(eq(authUser.id, account.userId))
    : [];
  const firstName = !!before && !before.name.trim();
  const base = handleFrom(name);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const handle =
      !firstName || base === 'trader'
        ? account.handle
        : attempt === 0
          ? base
          : `${base.slice(0, 25)}-${randomSuffix()}`;
    try {
      return await database.transaction(async (tx) => {
        const [updated] = await tx
          .update(accounts)
          .set({ displayName: name, handle })
          .where(eq(accounts.id, account.id))
          .returning();
        if (account.userId) await tx.update(authUser).set({ name }).where(eq(authUser.id, account.userId));
        return updated;
      });
    } catch (err) {
      // The handle was taken: try another.
      if (!isUniqueViolation(err) || handle === account.handle) throw err;
    }
  }
  throw new Error(`could not find a free handle for account ${account.id}`);
}

/**
 * Record that `account`'s person agreed to `version` of the terms of use
 * (`POST /me/terms`). Agreeing again to the version already recorded keeps
 * the first time. Returns the account as stored.
 */
export async function acceptTerms(account: Account, version: string, database: Db = getDb()): Promise<Account> {
  const [updated] = await database
    .update(accounts)
    .set({ termsVersion: version, termsAcceptedAt: new Date() })
    .where(and(eq(accounts.id, account.id), sql`${accounts.termsVersion} is distinct from ${version}`))
    .returning();
  if (updated) {
    events.log('terms.accepted', { accountId: account.id });
    return updated;
  }
  const [current] = await database.select().from(accounts).where(eq(accounts.id, account.id));
  return current;
}
