/**
 * The trading widget's staged trades (issue #77): bets on several of a
 * problem's markets, sized in money, placed together. Pure; where a trade takes
 * a price is the market maker's, as a `PriceCurve` (`lib/price-curve.ts`, from
 * the market's descriptor, `curveOf` in `lib/maker-ui.ts`): nothing here knows
 * which maker it is. Amounts in micro-units, as numbers (display and sizing
 * only: the engine prices every order itself).
 */
import { clampPrice, type PriceCurve } from './price-curve';

/**
 * One order of a stage: spend `amountMicro` on `side` (> 0), or sell `side` shares for that much (< 0). A sale
 * also fixes its shares, `sharesMicro` (< 0), when it is staged (#78's review): the shares sold are those shown
 * and held, whatever the price does meanwhile, and the amount is what they must fetch at least.
 */
export interface Leg {
  side: 'yes' | 'no';
  amountMicro: number;
  sharesMicro?: number;
}

/** A leg's own fields, without a stage's others. */
function legOf(l: Leg): Leg {
  return l.sharesMicro === undefined
    ? { side: l.side, amountMicro: l.amountMicro }
    : { side: l.side, amountMicro: l.amountMicro, sharesMicro: l.sharesMicro };
}

/** The YES price after one leg from `q`: by its fixed shares, or by its amount. */
function priceAfterLeg(q: number, leg: Leg, curve: PriceCurve): number | null {
  if (leg.sharesMicro === undefined) return curve.priceAfterSpend(q, leg.side, leg.amountMicro);
  // Selling YES lowers the YES price as buying NO does; selling NO raises it.
  return curve.priceAfterShares(q, leg.side === 'yes' ? leg.sharesMicro : -leg.sharesMicro);
}

/**
 * A staged trade on one market: its leg `side`/`amountMicro`, and, when the viewer moves against shares
 * they hold, `before`: the sale of those shares, placed first (#78). Typing an amount stages one leg.
 */
export interface Stage extends Leg {
  marketId: string;
  before?: Leg;
}

/** A stage's orders in the order they are placed: the sale `before` it, if any, then its own. */
export function legsOf(s: Leg & { before?: Leg }): Leg[] {
  const main = legOf(s);
  return s.before ? [s.before, main] : [main];
}

/** Amounts are staged in whole cents. */
export const CENT_MICRO = 10_000;

/** Changes smaller than this (in probability) are no trade. */
export const MIN_MOVE = 0.005;

type Staged = Leg & { before?: Leg };

/**
 * The YES price a stage leaves behind, from YES price `p`, its legs in order; `null` for a sale larger than
 * the market can pay.
 */
export function stagedPrice(p: number, curve: PriceCurve, s: Staged): number | null {
  let q: number | null = p;
  for (const leg of legsOf(s)) q = q === null ? null : priceAfterLeg(q, leg, curve);
  return q;
}

/** The YES price a stage's own leg starts from: after the sale `before` it, if any. */
export function legStart(p: number, curve: PriceCurve, s: Staged): number | null {
  return s.before ? stagedPrice(p, curve, s.before) : p;
}

/**
 * The shares of the stage's own leg (not of the sale `before` it), signed: bought (> 0) or sold (< 0);
 * `null` when a sale is impossible.
 */
export function stagedShares(p: number, curve: PriceCurve, s: Staged): number | null {
  // A sale's shares are fixed when it is staged.
  if (s.sharesMicro !== undefined) return s.sharesMicro;
  const from = legStart(p, curve, s);
  const q = from === null ? null : curve.priceAfterSpend(from, s.side, s.amountMicro);
  return from === null || q === null ? null : curve.sharesBetween(from, q, s.side);
}

/**
 * The viewer's belief for a market with a stage (#78): the YES price the stage leaves behind; without one, the
 * market price. It starts at the market whatever is held: the best trade for a belief doesn't depend on the shares
 * already paid for, so the position isn't drawn as a belief.
 *
 * `shown` is the price the page shows for the market (#219): its reference price, which the estimate fits, when it
 * has one. A stage trades the maker from its own price `p` (where the engine prices it), but without one the belief
 * is the price the timeline and the estimate show, so the widget's market line and the Prediction tab's agree.
 */
export function beliefOf(p: number, curve: PriceCurve, s: Staged | null, shown = p): number {
  return (s && stagedPrice(p, curve, s)) ?? shown;
}

/** Rounds toward zero to whole cents: a sale never sells more than the shares it was sized from. */
function centsTowardZero(micro: number): number {
  return Math.trunc(micro / CENT_MICRO) * CENT_MICRO;
}

/**
 * The stage that trades the market from its price to the belief `q` (#78): the net YES shares that move it
 * there. Moving up while holding NO sells NO first (`before`), at most what is held, and buys YES with the
 * rest; moving down mirrors it. In whole cents; `null` when `q` is within `MIN_MOVE` of the price. With no
 * position this is `stageForBelief`.
 */
export function stageForTarget(
  p: number,
  curve: PriceCurve,
  heldYesMicro: number,
  heldNoMicro: number,
  q: number,
): Omit<Stage, 'marketId'> | null {
  if (heldYesMicro === 0 && heldNoMicro === 0) return stageForBelief(p, q, curve);
  if (Math.abs(q - p) < MIN_MOVE) return null;
  const target = clampPrice(q);
  const delta = curve.sharesBetween(p, target, 'yes');
  if (delta === null) return null;
  const up = delta > 0;
  const other: Leg['side'] = up ? 'no' : 'yes';
  const held = up ? heldNoMicro : heldYesMicro;
  // Whole micro-shares: never more than held.
  const toSell = Math.floor(Math.min(held, Math.abs(delta)));
  const legs: Leg[] = [];
  let from = p;
  if (toSell > 0) {
    // Selling NO raises YES as buying YES does, and selling YES lowers it.
    const after = curve.priceAfterShares(p, up ? toSell : -toSell);
    const proceeds = (after === null ? null : curve.betToPrice(after, p))?.cost ?? 0;
    const amountMicro = -centsTowardZero(proceeds);
    if (amountMicro !== 0) {
      // The shares sold are fixed: all held means exactly what is held, whatever the price does by Bet.
      const sale = { side: other, amountMicro, sharesMicro: -toSell };
      legs.push(sale);
      from = priceAfterLeg(p, sale, curve) ?? p;
    }
  }
  const rest = Math.abs(delta) - toSell;
  if (rest > 0) {
    const reached = curve.priceAfterShares(from, up ? rest : -rest);
    const bet = reached === null ? null : curve.betToPrice(from, reached);
    const amountMicro = bet ? Math.round(bet.cost / CENT_MICRO) * CENT_MICRO : 0;
    if (bet && amountMicro > 0) legs.push({ side: bet.side, amountMicro });
  }
  if (legs.length === 0) return null;
  const main = legs[legs.length - 1];
  return legs.length === 2 ? { ...main, before: legs[0] } : main;
}

/** A stage's order as it is placed: its market, which leg (`before`: the sale first, `main`: its own) and what. */
export interface PlacedLeg extends Leg {
  marketId: string;
  role: 'before' | 'main';
}

/**
 * The order Bet places the stages' legs in (#78): every sale first, then the buys, each in the stages'
 * order. A market's sale `before` its buy so comes first, and what the sales pay is there for the buys.
 */
export function placementOrder(stages: Stage[]): PlacedLeg[] {
  const legs = stages.flatMap((s): PlacedLeg[] => [
    ...(s.before ? [{ marketId: s.marketId, role: 'before' as const, ...legOf(s.before) }] : []),
    { marketId: s.marketId, role: 'main', ...legOf(s) },
  ]);
  return [...legs.filter((l) => l.amountMicro < 0), ...legs.filter((l) => l.amountMicro >= 0)];
}

/**
 * The stages left after Bet: the legs that filled are gone (#78), so pressing Bet again places only what
 * didn't, and a sale that filled is never sold twice. A stage whose legs all filled is gone.
 */
export function afterPlacing(stages: Stage[], filled: Pick<PlacedLeg, 'marketId' | 'role'>[]): Stage[] {
  const did = (s: Stage, role: PlacedLeg['role']) => filled.some((f) => f.marketId === s.marketId && f.role === role);
  return stages.flatMap((s): Stage[] => {
    const before = s.before && !did(s, 'before') ? s.before : undefined;
    const main = did(s, 'main') ? undefined : legOf(s);
    if (main) return [before ? { marketId: s.marketId, ...main, before } : { marketId: s.marketId, ...main }];
    return before ? [{ marketId: s.marketId, ...before }] : [];
  });
}

/**
 * The stage that moves YES from `p` to the belief `q`: the cheapest way, by
 * buying the side the belief favours, rounded to whole cents. `null` when the
 * belief is within `MIN_MOVE` of the price.
 */
export function stageForBelief(p: number, q: number, curve: PriceCurve): Pick<Stage, 'side' | 'amountMicro'> | null {
  if (Math.abs(q - p) < MIN_MOVE) return null;
  const bet = curve.betToPrice(p, q);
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

/**
 * The order the engine takes for a stage's own leg (from the price after its sale `before`, if any): shares as
 * integer micro-shares, buys rounded down, sales up to fewer. For the sale, pass `before` as the stage.
 */
export function orderShares(p: number, curve: PriceCurve, s: Staged): bigint | null {
  const d = stagedShares(p, curve, s);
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
export function stageProblem(p: number, curve: PriceCurve, s: Staged): string | null {
  let from: number | null = p;
  for (const leg of legsOf(s)) {
    if (from === null || stagedPrice(from, curve, leg) === null)
      return leg.amountMicro > 0
        ? 'too large for this market: no price is that far.'
        : 'more than the market can pay back for these shares.';
    if (orderShares(from, curve, leg) === null) return 'too small to trade.';
    from = stagedPrice(from, curve, leg);
  }
  return null;
}

/** What a list of stages spends on buys and takes in from sales (their legs'), both as positive amounts. */
export function stageTotals(stages: (Pick<Stage, 'amountMicro'> & { before?: Leg })[]): {
  buysMicro: number;
  salesMicro: number;
} {
  let buysMicro = 0;
  let salesMicro = 0;
  for (const leg of stages.flatMap((s) => (s.before ? [s.before, s] : [s]))) {
    if (leg.amountMicro > 0) buysMicro += leg.amountMicro;
    else salesMicro -= leg.amountMicro;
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
 * Why Bet is disabled, when nothing can be placed (#98's review); null when something can, or when nothing is
 * staged yet. Signed-in viewers only: signed out, Bet is a sign-in link.
 */
export function betBlocked(
  stages: Pick<Stage, 'marketId' | 'amountMicro'>[],
  openIds: string[],
  unresolvedIds: string[] = [],
): string | null {
  if (placeable(stages, openIds, unresolvedIds).length > 0) return null;
  if (stages.some((s) => s.amountMicro !== 0)) return 'Its market has closed: nothing left to place.';
  if (stages.length > 0) return 'Type an amount to bet.';
  // Nothing staged: Bet is off, and the widget above already says how to stage (#158).
  return null;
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
