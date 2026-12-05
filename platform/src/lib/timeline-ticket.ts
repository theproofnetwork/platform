import { money } from './format';
import type { Side } from './redeem';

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
