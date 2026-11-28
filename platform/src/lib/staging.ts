/**
 * The trading widget's staged trades (issue #77): bets on several of a
 * problem's markets, sized in money, placed together. Pure; the maths is in
 * `lib/forecast.ts`. Amounts and `b` in micro-units, as numbers (display and
 * sizing only: the engine prices every order itself).
 */
import { betToPrice, priceAfterSpend, sharesBetween } from './forecast';

/** A staged trade: spend `amountMicro` on `side` (> 0), or sell `side` shares for that much (< 0). */
export interface Stage {
  marketId: string;
  side: 'yes' | 'no';
  amountMicro: number;
}

/** Amounts are staged in whole cents. */
export const CENT_MICRO = 10_000;

/** Changes smaller than this (in probability) are no trade. */
export const MIN_MOVE = 0.005;

/** The YES price a stage leaves behind, from YES price `p`; `null` for a sale larger than the market can pay. */
export function stagedPrice(p: number, b: number, s: Pick<Stage, 'side' | 'amountMicro'>): number | null {
  return priceAfterSpend(p, s.side, s.amountMicro, b);
}

/** The stage's shares of its side, signed: bought (> 0) or sold (< 0); `null` when the sale is impossible. */
export function stagedShares(p: number, b: number, s: Pick<Stage, 'side' | 'amountMicro'>): number | null {
  const q = stagedPrice(p, b, s);
  return q === null ? null : sharesBetween(p, q, s.side, b);
}

/**
 * The stage that moves YES from `p` to the belief `q`: the cheapest way, by
 * buying the side the belief favours, rounded to whole cents. `null` when the
 * belief is within `MIN_MOVE` of the price.
 */
export function stageForBelief(p: number, q: number, b: number): Pick<Stage, 'side' | 'amountMicro'> | null {
  if (Math.abs(q - p) < MIN_MOVE) return null;
  const bet = betToPrice(p, q, b);
  if (!bet) return null;
  const amountMicro = Math.round(bet.cost / CENT_MICRO) * CENT_MICRO;
  return amountMicro > 0 ? { side: bet.side, amountMicro } : null;
}

/** "+300", "−100.5": an amount typed into the widget, in currency units, to micro-units; `null` if unreadable. */
export function parseAmount(text: string): number | null {
  const t = text.replace(/[\s,]/g, '').replace(/^\+/, '').replace(/^[−–]/, '-');
  if (!/^-?\d+(\.\d{0,2})?$/.test(t)) return null;
  const v = Math.round(Number(t) * 100) * CENT_MICRO;
  return Number.isFinite(v) && v !== 0 ? v : null;
}

/** The order the engine takes for a stage: shares as integer micro-shares, buys rounded down, sales up to fewer. */
export function orderShares(p: number, b: number, s: Pick<Stage, 'side' | 'amountMicro'>): bigint | null {
  const d = stagedShares(p, b, s);
  if (d === null) return null;
  const n = d >= 0 ? Math.floor(d) : -Math.floor(-d);
  return n === 0 ? null : BigInt(n);
}
