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

/** What an order may exceed its staged amount by: a cent, for the rounding of shares and of the cost. */
export const ORDER_TOLERANCE_MICRO = CENT_MICRO;

/**
 * The order's `maxCostMicro`: the amount staged at the price the person saw,
 * plus `ORDER_TOLERANCE_MICRO`, signed like the engine's cost (a sale's is
 * negative: it must pay at least the staged proceeds, less the tolerance).
 * If the market has moved against the stage since, the engine refuses the
 * order (`slippage_exceeded`) rather than charge more than was shown.
 */
export function orderBound(s: Pick<Stage, 'amountMicro'>): bigint {
  return BigInt(Math.round(s.amountMicro)) + BigInt(ORDER_TOLERANCE_MICRO);
}

/** Why a stage can't become an order, in words; null when it can. */
export function stageProblem(p: number, b: number, s: Pick<Stage, 'side' | 'amountMicro'>): string | null {
  if (stagedPrice(p, b, s) === null)
    return s.amountMicro > 0
      ? 'too large for this market: no price is that far.'
      : 'more than the market can pay back for these shares.';
  return orderShares(p, b, s) === null ? 'too small to trade.' : null;
}

/** What a list of stages spends on buys and takes in from sales, both as positive amounts. */
export function stageTotals(stages: Pick<Stage, 'amountMicro'>[]): { buysMicro: number; salesMicro: number } {
  let buysMicro = 0;
  let salesMicro = 0;
  for (const s of stages) {
    if (s.amountMicro > 0) buysMicro += s.amountMicro;
    else salesMicro -= s.amountMicro;
  }
  return { buysMicro, salesMicro };
}

/**
 * The stages the widget lists, totals and places: those with an amount, on a market still open. A stage
 * with no amount yet (Yes or No picked, nothing typed) isn't a trade, and one whose market closed while it
 * was staged can't become an order (#78's review: both used to count in the total, the second unseen).
 */
export function placeable<S extends Pick<Stage, 'marketId' | 'amountMicro'>>(
  stages: S[],
  openIds: string[],
  /**
   * Markets whose last try got no answer (a "?" stage): kept even once their market closed, since Bet
   * replays the same order by its key, which tells whether it filled (#98's review).
   */
  unresolvedIds: string[] = [],
): S[] {
  return stages.filter(
    (s) => s.amountMicro !== 0 && (openIds.includes(s.marketId) || unresolvedIds.includes(s.marketId)),
  );
}

/**
 * Why Bet is disabled, when nothing can be placed (#98's review); null when something can. Signed-in
 * viewers only: signed out, Bet is a sign-in link.
 */
export function betBlocked(
  stages: Pick<Stage, 'marketId' | 'amountMicro'>[],
  openIds: string[],
  unresolvedIds: string[] = [],
): string | null {
  if (placeable(stages, openIds, unresolvedIds).length > 0) return null;
  if (stages.some((s) => s.amountMicro !== 0)) return 'Its market has closed: nothing left to place.';
  if (stages.length > 0) return 'Type an amount to bet.';
  return 'Nothing staged yet: drag a market’s dot, or pick one and type an amount.';
}

/**
 * The note under Bet on how each order is bounded, as `orderBound` bounds it: a buy costs at most its
 * amount staged plus the tolerance, a sale pays at least its amount less it.
 */
export function boundNote(stages: Pick<Stage, 'amountMicro'>[]): string {
  const cents = ORDER_TOLERANCE_MICRO / CENT_MICRO;
  const tolerance = `${cents} ${cents === 1 ? 'cent' : 'cents'}`;
  const buys = stages.some((s) => s.amountMicro > 0);
  const sales = stages.some((s) => s.amountMicro < 0);
  const buy = `no buy costs more than its amount staged plus ${tolerance}`;
  const sale = `no sale pays less than its amount staged minus ${tolerance}`;
  return `One order per market: ${buys && sales ? `${buy}, and ${sale}` : sales ? sale : buy}.`;
}
