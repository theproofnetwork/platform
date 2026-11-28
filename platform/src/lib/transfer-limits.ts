import { money } from './format';
import { parseAmount } from './money';

/**
 * How small and how often a transfer may be (review of #97): without them one
 * sender could flood a recipient's portfolio with transfers of 1 micro-unit,
 * each with a note. Pure and client-safe, so the form and the API agree.
 */

/** The smallest transfer: `0.01 \$`. */
export const TRANSFER_MIN_MICRO = 10_000n;

/** At most this many transfers from one sender to one recipient in any 24 hours. */
export const TRANSFERS_PER_RECIPIENT_PER_DAY = 20;

/** The longest search for a recipient, as `GET /accounts?q=` takes it. */
export const RECIPIENT_QUERY_MAX = 30;

/**
 * What the send form reads from its amount field: the micro-units, and what
 * is wrong with them in words (`null` when they can be sent). Nothing typed
 * is neither.
 */
export function transferAmount(input: string, balanceMicro: bigint): { micro: bigint | null; problem: string | null } {
  if (input.trim() === '') return { micro: null, problem: null };
  const parsed = parseAmount(input);
  if ('problem' in parsed) return { micro: null, problem: parsed.problem };
  const micro = parsed.micro;
  if (micro < TRANSFER_MIN_MICRO) return { micro, problem: `At least ${money(TRANSFER_MIN_MICRO)}.` };
  if (micro > balanceMicro) return { micro, problem: `You have ${money(balanceMicro)}.` };
  return { micro, problem: null };
}

/** A recipient search as typed, ready for `GET /accounts?q=`: without a leading `@`, trimmed, at most 30 characters; `null` for nothing to search. */
export function recipientQuery(input: string): string | null {
  const q = input.trim().replace(/^@+/, '').trim().slice(0, RECIPIENT_QUERY_MAX);
  return q === '' ? null : q;
}
