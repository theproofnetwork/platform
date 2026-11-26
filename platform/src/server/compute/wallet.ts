import { eq, sql } from 'drizzle-orm';
import { usageEntries, wallets, type Wallet } from '@/db/verify-schema';
import type { Db, Executor, Tx } from '../ledger';

/**
 * Compute wallets: real money in micro-dollars, never play money. A wallet
 * holds a free balance, which refills over time up to a cap, and a paid one.
 * Top-up is `topUp`; pay as you go is a credit limit above zero. Free is spent
 * first.
 */

/** $1.00, refilled in full over 30 days. */
export const FREE_CAP_MICRO = 1_000_000n;
export const FREE_PERIOD_MS = 30 * 86_400_000;

const MS_PER_HOUR = 3_600_000n;

/** The price of `ms` of compute, rounded up. */
export function priceOf(ms: number, pricePerHourMicro: bigint): bigint {
  return (BigInt(ms) * pricePerHourMicro + MS_PER_HOUR - 1n) / MS_PER_HOUR;
}

/** The free balance at `now`. The returned time never runs ahead, so fractions aren't lost or gained. */
export function refilled(free: bigint, freeAt: Date, now: Date): { free: bigint; freeAt: Date } {
  if (free >= FREE_CAP_MICRO) return { free, freeAt: now > freeAt ? now : freeAt };
  const elapsed = now.getTime() - freeAt.getTime();
  if (elapsed <= 0) return { free, freeAt };
  const period = BigInt(FREE_PERIOD_MS);
  const earned = (BigInt(elapsed) * FREE_CAP_MICRO) / period;
  if (free + earned >= FREE_CAP_MICRO) return { free: FREE_CAP_MICRO, freeAt: now };
  // The time `earned` took, rounded up.
  const used = (earned * period + FREE_CAP_MICRO - 1n) / FREE_CAP_MICRO;
  return { free: free + earned, freeAt: new Date(freeAt.getTime() + Number(used)) };
}

export function available(w: Wallet): bigint {
  return w.freeMicro + w.paidMicro + w.creditLimitMicro;
}

/** The wallet, opened if needed, refilled and locked until the transaction ends. */
export async function lockWallet(tx: Tx, accountId: string, now: Date): Promise<Wallet> {
  const opened = await tx
    .insert(wallets)
    .values({ accountId, freeMicro: FREE_CAP_MICRO, freeAt: now })
    .onConflictDoNothing()
    .returning();
  if (opened[0]) await record(tx, accountId, 'refill', FREE_CAP_MICRO, 0n, now);
  const [wallet] = await tx.select().from(wallets).where(eq(wallets.accountId, accountId)).for('update');
  const next = refilled(wallet.freeMicro, wallet.freeAt, now);
  const earned = next.free - wallet.freeMicro;
  if (earned === 0n) return wallet;
  await record(tx, accountId, 'refill', earned, 0n, now);
  const [updated] = await tx
    .update(wallets)
    .set({ freeMicro: next.free, freeAt: next.freeAt })
    .where(eq(wallets.accountId, accountId))
    .returning();
  return updated;
}

export interface Split {
  free: bigint;
  paid: bigint;
}

/** Charges `amount`, free balance first. Null, with nothing changed, when the wallet can't cover it. */
export async function charge(
  tx: Tx,
  accountId: string,
  amount: bigint,
  jobId: string,
  now: Date,
): Promise<Split | null> {
  if (amount < 0n) throw new Error('a charge is never negative');
  const wallet = await lockWallet(tx, accountId, now);
  if (available(wallet) < amount) return null;
  const free = wallet.freeMicro < amount ? wallet.freeMicro : amount;
  const split = { free, paid: amount - free };
  if (amount > 0n) await move(tx, accountId, 'charge', -split.free, -split.paid, now, { jobId });
  return split;
}

/** Gives back up to `amount` of what a job charged, paid balance first. Returns what was given back. */
export async function refund(
  tx: Tx,
  accountId: string,
  amount: bigint,
  charged: Split,
  jobId: string,
  now: Date,
): Promise<Split> {
  if (amount <= 0n) return { free: 0n, paid: 0n };
  const paid = charged.paid < amount ? charged.paid : amount;
  const rest = amount - paid;
  const back = { paid, free: charged.free < rest ? charged.free : rest };
  if (back.free + back.paid === 0n) return back;
  const wallet = await lockWallet(tx, accountId, now);
  // What refilled meanwhile counts: a refund never lifts the free balance above its cap.
  const room = wallet.freeMicro < FREE_CAP_MICRO ? FREE_CAP_MICRO - wallet.freeMicro : 0n;
  const free = back.free < room ? back.free : room;
  if (free + back.paid > 0n) await move(tx, accountId, 'refund', free, back.paid, now, { jobId });
  return { free, paid: back.paid };
}

/** Adds to the paid balance, once per payment. False when this payment is already booked. */
export async function topUp(
  database: Db,
  accountId: string,
  amount: bigint,
  paymentRef: string,
  now: Date = new Date(),
): Promise<boolean> {
  if (amount <= 0n) throw new Error('a top-up is positive');
  return database.transaction(async (tx) => {
    await lockWallet(tx, accountId, now);
    const booked = await record(tx, accountId, 'topup', 0n, amount, now, { ref: paymentRef });
    if (!booked) return false;
    await tx
      .update(wallets)
      .set({ paidMicro: sql`${wallets.paidMicro} + ${amount}` })
      .where(eq(wallets.accountId, accountId));
    return true;
  });
}

async function move(
  tx: Tx,
  accountId: string,
  kind: 'charge' | 'refund',
  free: bigint,
  paid: bigint,
  now: Date,
  refs: { jobId: string },
): Promise<void> {
  await record(tx, accountId, kind, free, paid, now, refs);
  await tx
    .update(wallets)
    .set({ freeMicro: sql`${wallets.freeMicro} + ${free}`, paidMicro: sql`${wallets.paidMicro} + ${paid}` })
    .where(eq(wallets.accountId, accountId));
}

async function record(
  tx: Executor,
  accountId: string,
  kind: 'refill' | 'topup' | 'charge' | 'refund',
  freeMicro: bigint,
  paidMicro: bigint,
  createdAt: Date,
  refs: { jobId?: string; ref?: string } = {},
): Promise<boolean> {
  const rows = await tx
    .insert(usageEntries)
    .values({ accountId, kind, freeMicro, paidMicro, createdAt, ...refs })
    .onConflictDoNothing({ target: [usageEntries.kind, usageEntries.ref] })
    .returning({ id: usageEntries.id });
  return rows.length > 0;
}
