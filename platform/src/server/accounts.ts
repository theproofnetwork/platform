import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { accounts, type Account } from '@/db/schema';
import { unitsToMicro } from '@/lib/money';
import * as events from './events';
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
  /** Defaults to `startingBalanceMicro()`. */
  grantMicro?: bigint;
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
      })
      .returning();
    const grant = input.grantMicro ?? startingBalanceMicro();
    const balanceMicro = await credit(tx, row.id, grant, 'grant');
    return { ...row, balanceMicro };
  });
  events.log('account.created', { accountId: account.id });
  return account;
}

/** A handle from a name or an email: lower case, `a-z0-9-`, at most 32 characters. */
export function handleBase(name: string, email: string): string {
  const source = name.trim() || email.split('@')[0];
  const base = source
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return base || 'trader';
}

/**
 * The trader account of a Better Auth user, created with its starting grant
 * the first time. Idempotent and safe under concurrency: the unique index on
 * `user_id` decides a race, and the loser reads the winner's row.
 */
export async function ensureAccountForUser(
  user: { id: string; name: string; email: string },
  database: Db = getDb(),
): Promise<Account> {
  const [existing] = await database.select().from(accounts).where(eq(accounts.userId, user.id));
  if (existing) return existing;

  const base = handleBase(user.name, user.email);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const handle = attempt === 0 ? base : `${base}-${randomBytes(3).toString('hex')}`;
    try {
      return await createAccount({ handle, displayName: user.name.trim() || handle, userId: user.id }, database);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const [winner] = await database.select().from(accounts).where(eq(accounts.userId, user.id));
      if (winner) return winner;
      // The handle was taken by someone else: try another.
    }
  }
  throw new Error(`could not find a free handle for user ${user.id}`);
}
