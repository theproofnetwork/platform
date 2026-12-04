import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation, pgErrorCode } from '@/db/errors';
import { accounts, ledgerEntries, transfers, type Transfer } from '@/db/schema';
import { money } from '@/lib/format';
import {
  dailyRoomOf,
  earnedOf,
  TRANSFER_DAILY_MAX_MICRO,
  TRANSFER_MIN_MICRO,
  TRANSFER_WINDOW_HOURS,
  TRANSFERS_ENABLED,
  TRANSFERS_PAUSED_MESSAGE,
} from '@/lib/transfer-limits';
import { cleanTransferNote, TRANSFER_NOTE_MAX } from '@/lib/transfer-note';
import { ApiError } from './api/errors';
import { requireNotBanned } from './bans';
import * as events from './events';
import { credit, lockAccounts, type Db, type Executor } from './ledger';
import { presentTransfer, type TransferView } from './views';

/**
 * Sending play money to another trader (issue #70): to pool it, lend it, pay
 * it back. A transfer is one balanced pair of `transfer` ledger rows, the
 * sender's negative and the recipient's positive, written with the
 * `transfers` row and both balance caches in one transaction. It moves money
 * and makes none, so the total supply never changes.
 *
 * Decided on #97:
 * - **Anyone with an account can receive**, named by handle. A house account
 *   or a market maker is "no trader", the same 404 as a handle nobody has; the
 *   answer never says more about an account than that its handle exists (no
 *   email, institution or sign-up state).
 * - **Only earned money can be sent** (`sendableMicro`): the balance less the
 *   grants the account was given, so a sign-up grant can't simply be sent on.
 *   Money received in a transfer is the sender's earnings, so it counts as
 *   earned for the recipient too.
 * - **Grants can still be pooled through trades**: one account trading against
 *   another's grant, through a market, turns it into earnings without the
 *   market resolving (the review of #97). So an account sends at most
 *   `TRANSFER_DAILY_MAX_MICRO` (100) in any 24 hours, which bounds how fast
 *   such money moves on to a third account. A decision for Yannick to confirm.
 * - A banned account (issue #80) can't send, but can still receive.
 * - A transfer is at least `TRANSFER_MIN_MICRO` (0.01), against flooding a
 *   recipient with dust; how often is bounded by the account's rate limit.
 *
 * Paused (issue #285): while `TRANSFERS_ENABLED` is off, `sendTransfer`, the
 * only code that writes a `transfers` row, refuses every new send with
 * `403 transfers_paused`. A retry with the key of a transfer sent before the
 * pause still answers with that transfer, so nobody is told it failed.
 */

export interface SendInput {
  fromAccountId: string;
  /** The recipient's handle. */
  to: string;
  amountMicro: bigint;
  note?: string | null;
  idempotencyKey?: string | null;
}

export interface Sent extends TransferView {
  balanceAfterMicro: bigint;
  /** True when an `idempotencyKey` replay returned the original transfer. */
  replayed: boolean;
}

/** Deadlock (40P01) and serialization failure (40001): the transaction was rolled back and may run again. */
const RETRYABLE = new Set(['40P01', '40001']);
const ATTEMPTS = 3;

/** Everything the account was ever granted: the sum of its `grant` ledger rows. */
export async function grantedMicro(ex: Executor, accountId: string): Promise<bigint> {
  const [row] = await ex
    .select({ sum: sql<string>`coalesce(sum(${ledgerEntries.deltaMicro}), 0)` })
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.accountId, accountId), eq(ledgerEntries.reason, 'grant')));
  return BigInt(row.sum);
}

/** What the account sent in the last `TRANSFER_WINDOW_HOURS`, by the database's clock. */
export async function sentLastDayMicro(ex: Executor, accountId: string): Promise<bigint> {
  const [row] = await ex
    .select({ sum: sql<string>`coalesce(sum(${transfers.amountMicro}), 0)` })
    .from(transfers)
    .where(
      and(
        eq(transfers.fromAccountId, accountId),
        gt(transfers.createdAt, sql`clock_timestamp() - make_interval(hours => ${TRANSFER_WINDOW_HOURS})`),
      ),
    );
  return BigInt(row.sum);
}

export interface SendingLimits {
  /** The balance less the grants, never below 0. */
  earnedMicro: bigint;
  /** What it sent in the last 24 hours. */
  sentLastDayMicro: bigint;
  /** What it may send now: the smaller of what it earned and what is left of the daily cap. */
  sendableMicro: bigint;
}

export async function sendingLimits(
  account: { id: string; balanceMicro: bigint },
  ex: Executor = getDb(),
): Promise<SendingLimits> {
  const earned = earnedOf(account.balanceMicro, await grantedMicro(ex, account.id));
  const sent = await sentLastDayMicro(ex, account.id);
  const room = dailyRoomOf(sent);
  return { earnedMicro: earned, sentLastDayMicro: sent, sendableMicro: earned < room ? earned : room };
}

/** What the account may send now: what it earned, at most what is left of the daily cap. */
export async function sendableMicro(
  account: { id: string; balanceMicro: bigint },
  ex: Executor = getDb(),
): Promise<bigint> {
  return (await sendingLimits(account, ex)).sendableMicro;
}

export async function sendTransfer(input: SendInput, database: Db = getDb()): Promise<Sent> {
  if (input.amountMicro <= 0n) throw new ApiError(400, 'validation_error', 'a transfer must be more than 0');
  if (input.amountMicro < TRANSFER_MIN_MICRO) {
    throw new ApiError(400, 'amount_too_small', `a transfer is at least ${money(TRANSFER_MIN_MICRO)}`, {
      minMicro: TRANSFER_MIN_MICRO.toString(),
    });
  }
  const note = cleanTransferNote(input.note);
  if (note !== null && note.length > TRANSFER_NOTE_MAX) {
    throw new ApiError(400, 'validation_error', `a note is at most ${TRANSFER_NOTE_MAX} characters`);
  }
  const key = input.idempotencyKey ?? null;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const sent = await database.transaction((tx) => runTransfer(tx, { ...input, note, idempotencyKey: key }));
      if (!sent.replayed) events.log('transfer.sent', { accountId: input.fromAccountId });
      return sent;
    } catch (err) {
      // Two retries with one key raced past the in-transaction check: the loser returns the winner's transfer.
      if (key && isUniqueViolation(err)) {
        const replay = await findByKey(database, input.fromAccountId, key);
        if (replay) return replayOf(database, replay, input, note);
      }
      // Every write that moves money between accounts locks them in id order (`lockAccounts`), so this
      // should not happen; if a path ever does deadlock with this one, the rolled-back send is safe to rerun.
      const code = pgErrorCode(err);
      if (code && RETRYABLE.has(code) && attempt < ATTEMPTS) continue;
      throw err;
    }
  }
}

async function runTransfer(
  tx: Executor,
  input: SendInput & { note: string | null; idempotencyKey: string | null },
): Promise<Sent> {
  if (input.idempotencyKey) {
    const replay = await findByKey(tx, input.fromAccountId, input.idempotencyKey);
    if (replay) return replayOf(tx, replay, input, input.note);
  }
  // Paused (issue #285): no new transfer. A retry of one sent before the pause still gets it back, above.
  if (!TRANSFERS_ENABLED) throw new ApiError(403, 'transfers_paused', TRANSFERS_PAUSED_MESSAGE);

  const [recipient] = await tx
    .select()
    .from(accounts)
    // Not a deleted account (#360): it has no one to receive the money, which would be lost.
    .where(and(eq(accounts.handle, input.to), eq(accounts.isHouse, false), isNull(accounts.deletedAt)));
  if (!recipient) throw new ApiError(404, 'not_found', `no trader @${input.to}`);
  if (recipient.id === input.fromAccountId) {
    throw new ApiError(400, 'invalid_recipient', 'you cannot send money to yourself');
  }

  // Both rows, in id order, as a trade or a settlement takes them: none of them can deadlock with this.
  const locked = await lockAccounts(tx, [input.fromAccountId, recipient.id]);
  const sender = locked.find((a) => a.id === input.fromAccountId);
  if (!sender) throw new ApiError(404, 'not_found', 'no such account');
  if (sender.isHouse) throw new ApiError(400, 'invalid_recipient', 'a house account does not send transfers');
  // A banned account can't send, checked again under its lock, which a ban takes too (issue #80); it can
  // still receive: a ban stops what the account does, not what others do for it.
  requireNotBanned(sender);
  // Read under the sender's lock: two sends at once can't both spend the same earnings, or the same daily room.
  const limits = await sendingLimits(sender, tx);
  const sendable = limits.sendableMicro;
  if (input.amountMicro > sendable) {
    const why =
      limits.earnedMicro > sendable
        ? `at most ${money(TRANSFER_DAILY_MAX_MICRO)} in any ${TRANSFER_WINDOW_HOURS} hours, and you sent ${money(limits.sentLastDayMicro)} in the last ${TRANSFER_WINDOW_HOURS}`
        : 'what you earned, not the grants you were given';
    throw new ApiError(409, 'exceeds_sendable', `you can send up to ${money(sendable)}: ${why}`, {
      amountMicro: input.amountMicro.toString(),
      sendableMicro: sendable.toString(),
      balanceMicro: sender.balanceMicro.toString(),
      dailyMaxMicro: TRANSFER_DAILY_MAX_MICRO.toString(),
      sentLastDayMicro: limits.sentLastDayMicro.toString(),
    });
  }

  const [transfer] = await tx
    .insert(transfers)
    .values({
      fromAccountId: sender.id,
      toAccountId: recipient.id,
      amountMicro: input.amountMicro,
      note: input.note,
      idempotencyKey: input.idempotencyKey,
    })
    .returning();
  const balanceAfterMicro = await credit(tx, sender.id, -input.amountMicro, 'transfer', { transferId: transfer.id });
  await credit(tx, recipient.id, input.amountMicro, 'transfer', { transferId: transfer.id });

  return { ...presentTransfer(transfer, sender.id, recipient), balanceAfterMicro, replayed: false };
}

async function findByKey(ex: Executor, fromAccountId: string, key: string): Promise<Transfer | null> {
  const [row] = await ex
    .select()
    .from(transfers)
    .where(and(eq(transfers.fromAccountId, fromAccountId), eq(transfers.idempotencyKey, key)));
  return row ?? null;
}

/** A key names one transfer: the same key for another one is a mistake, not a retry. */
async function replayOf(ex: Executor, t: Transfer, input: SendInput, note: string | null): Promise<Sent> {
  const [recipient] = await ex.select().from(accounts).where(eq(accounts.id, t.toAccountId));
  const same = recipient?.handle === input.to && t.amountMicro === input.amountMicro && t.note === note;
  if (!same) throw new ApiError(422, 'idempotency_conflict', 'this key was used for another transfer');
  const [sender] = await ex.select().from(accounts).where(eq(accounts.id, t.fromAccountId));
  return {
    ...presentTransfer(t, t.fromAccountId, recipient),
    balanceAfterMicro: sender?.balanceMicro ?? 0n,
    replayed: true,
  };
}
