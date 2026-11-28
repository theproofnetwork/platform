import { and, asc, eq, inArray } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation, pgErrorCode } from '@/db/errors';
import { accounts, transfers, type Transfer } from '@/db/schema';
import { cleanTransferNote, TRANSFER_NOTE_MAX } from '@/lib/transfer-note';
import { ApiError } from './api/errors';
import * as events from './events';
import { credit, type Db, type Executor } from './ledger';
import { findProfile, presentTransfer, type TransferView } from './views';

/**
 * Sending play money to another trader (issue #70): to pool it, lend it, pay
 * it back. A transfer is one balanced pair of `transfer` ledger rows, the
 * sender's negative and the recipient's positive, written with the
 * `transfers` row and both balance caches in one transaction. It moves money
 * and makes none, so the total supply never changes.
 *
 * The recipient is named by handle, and must have a public profile
 * (`views.findProfile`): an account that has done nothing public, a house
 * account or a market maker is "no such trader", exactly as its profile is a
 * 404, so a transfer can't tell anyone whether a named person has signed up.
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

export async function sendTransfer(input: SendInput, database: Db = getDb()): Promise<Sent> {
  if (input.amountMicro <= 0n) throw new ApiError(400, 'validation_error', 'a transfer must be more than 0');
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
      // Two transfers between the same accounts take their locks in one order, but a market's
      // settlement takes them in another; Postgres then aborts one of the two, which is safe to rerun.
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

  const recipient = await findProfile(input.to, tx);
  if (!recipient) throw new ApiError(404, 'not_found', `no trader @${input.to}`);
  if (recipient.id === input.fromAccountId) {
    throw new ApiError(400, 'invalid_recipient', 'you cannot send money to yourself');
  }

  // Both rows, in id order: two transfers between the same pair of accounts never deadlock.
  const locked = await tx
    .select()
    .from(accounts)
    .where(inArray(accounts.id, [input.fromAccountId, recipient.id]))
    .orderBy(asc(accounts.id))
    .for('update');
  const sender = locked.find((a) => a.id === input.fromAccountId);
  if (!sender) throw new ApiError(404, 'not_found', 'no such account');
  if (sender.isHouse) throw new ApiError(400, 'invalid_recipient', 'a house account does not send transfers');
  if (sender.balanceMicro < input.amountMicro) {
    throw new ApiError(409, 'insufficient_balance', 'not enough money', {
      amountMicro: input.amountMicro.toString(),
      balanceMicro: sender.balanceMicro.toString(),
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
