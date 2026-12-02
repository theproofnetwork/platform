import { money } from './format';
import { parseAmount } from './money';

/**
 * What a transfer may be (issue #70, decided on #97). Pure and client-safe, so
 * the form and the API agree.
 */

/**
 * Whether traders can send each other money (issue #70). Off: transfers are
 * paused (issue #285). `sendTransfer` refuses every new one with
 * `403 transfers_paused`, and no page shows the send form; past transfers
 * still show, and `GET /me/transfers` still lists them. To turn transfers back
 * on, set this to `true` (see ARCHITECTURE.md, "Transfers are paused").
 */
export const TRANSFERS_ENABLED: boolean = false;

/** What a refused transfer says while they are paused. */
export const TRANSFERS_PAUSED_MESSAGE = 'Transfers are paused';

/** The smallest transfer, `0.01 $𝕚`: against flooding a recipient with dust. */
export const TRANSFER_MIN_MICRO = 10_000n;

/** The longest search for a recipient, as `GET /accounts?q=` takes it. */
export const RECIPIENT_QUERY_MAX = 30;

/**
 * What an account may send: its balance less the grants it was given, never
 * below 0. Only earned money moves, so free grants can't be pooled into one
 * account; money received in a transfer was the sender's earnings, and is the
 * recipient's too.
 */
export function sendableOf(balanceMicro: bigint, grantedMicro: bigint): bigint {
  const earned = balanceMicro - grantedMicro;
  return earned > 0n ? earned : 0n;
}

/**
 * What the send form reads from its amount field: the micro-units, and what
 * is wrong with them in words (`null` when they can be sent). Nothing typed
 * is neither.
 */
export function transferAmount(input: string, sendableMicro: bigint): { micro: bigint | null; problem: string | null } {
  if (input.trim() === '') return { micro: null, problem: null };
  const parsed = parseAmount(input);
  if ('problem' in parsed) return { micro: null, problem: parsed.problem };
  const micro = parsed.micro;
  if (micro < TRANSFER_MIN_MICRO) return { micro, problem: `At least ${money(TRANSFER_MIN_MICRO)}.` };
  if (micro > sendableMicro) return { micro, problem: `You can send up to ${money(sendableMicro)}.` };
  return { micro, problem: null };
}

/** A recipient search as typed, ready for `GET /accounts?q=`: without a leading `@`, trimmed, at most 30 characters; `null` for nothing to search. */
export function recipientQuery(input: string): string | null {
  const q = input.trim().replace(/^@+/, '').trim().slice(0, RECIPIENT_QUERY_MAX);
  return q === '' ? null : q;
}
