import { money } from './format';
import type { Lean } from './matching';
import type { BookJson } from './orders-client';
import { otherSide, type Side } from './redeem';

export type TimelineRequest =
  | { kind: 'belief'; belief: number; capMicro?: string }
  | { kind: 'market'; outcome: Side; sharesMicro: string }
  | { kind: 'limit'; outcome: Side; side: 'buy' | 'sell'; sharesMicro: string; limitLevel: number };

export interface TimelinePreview {
  outcome: Side;
  side: 'buy' | 'sell';
  sharesMicro: string;
  filledMicro: string;
  restingMicro: string;
  costMicro: string;
  feeMicro: string;
  escrowMicro: string;
  redeemedPairsMicro: string;
  positionAfter: { yes: string; no: string } | null;
  limitedBy: ('balance' | 'cap' | 'depth')[];
  blocked: 'balance' | 'shares' | 'minimum' | null;
}

type Shares = { yes: string; no: string };

/**
 * A YES-space bid increases YES exposure and an ask increases NO exposure. Sell available opposite
 * shares when they cover the whole order. Otherwise buy the exposure the trader chose.
 */
export function timelineOrderFor(lean: Lean, size: bigint | null, free?: Shares | null) {
  const bidOutcome: Side = lean === 'bid' ? 'yes' : 'no';
  const saleOutcome = otherSide(bidOutcome);
  if (size !== null && free && BigInt(free[saleOutcome]) >= size) {
    return { side: 'sell' as const, outcome: saleOutcome };
  }
  return { side: 'buy' as const, outcome: bidOutcome };
}

export interface TimelineSnapshot {
  marketPrice: number;
  b: number;
  outstanding: Shares;
  feeBps: number;
  balanceMicro: string | null;
  held: Shares | null;
  free: Shares | null;
  book: BookJson | null;
}

/** Find the largest affordable whole micro-share size. */
export function fitTicket(wanted: bigint, allows: (size: bigint) => boolean): bigint {
  let low = 0n;
  let high = wanted;
  while (low < high) {
    const middle = (low + high + 1n) / 2n;
    if (allows(middle)) low = middle;
    else high = middle - 1n;
  }
  return low;
}

/** Parse the number as integer micro-units, preserving everything the user typed. */
export function parseTicketUnits(value: string): bigint | null {
  const match = /^(\d+)(?:\.(\d{0,6}))?$/.exec(value.trim());
  if (!match || match[1].length > 13) return null;
  const micro = BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0'));
  return micro > 0n && micro <= BigInt(Number.MAX_SAFE_INTEGER) ? micro : null;
}

/** The confirmation shows the exact bound the server will check, with at least two decimals. */
export function ticketMoney(micro: bigint): string {
  let decimals = 6;
  for (let step = 10n; decimals > 2 && micro % step === 0n; step *= 10n) decimals--;
  return money(micro, decimals);
}
