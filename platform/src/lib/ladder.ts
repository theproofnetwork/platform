import { costToMicro, microToFloat } from '@/lib/money';

/**
 * A ladder of rungs that reproduces the LMSR at its knots (issue #219, `specs/market-maker.md`, sections 3 and 9
 * step 5). Pure functions over integers: no storage, no accounts, no engine. A ladder is meant to be the market
 * maker that follows the LMSR (#219); this is the maths it will price with, written and tested first.
 *
 * ## The idea (3.1, 3.2)
 *
 * With `d = q_yes − q_no` the LMSR's cash is `F(|d|) − F(0)` with `F(x) = b·ln(1 + e^{x/b})`, once matched YES and NO
 * pairs are set aside (a pair is worth exactly 1: the pair identity, 3.1 and 6.2). A ladder replaces the curve by
 * rungs. Rung `k` sells `s_k` shares between two knots for the curve's cost between them, `c_k`, at the constant price
 * `a_k = c_k / s_k`. Above the opening price the rungs are asks for YES, below it asks for NO (the mirror image); a
 * filled rung is a bid for the same shares at the same price. Matching is by price, so the filled rungs always form a
 * prefix and the position `d` says which they are. The maker's cash at a knot is the LMSR's; between knots it is the
 * chord, which lies on or above the curve; so the loss is at most the LMSR's at the same `d`, at most `b·ln 2`.
 *
 * ## Units and rounding (section 4, rule 2; 3.3)
 *
 * Money is `bigint` micro-units and shares are `bigint` micro-shares. The only floats are in {@link buildLadder}, which
 * runs once when a market opens and stores integers; after that a fill is integer arithmetic on stored rungs. Every
 * fill is rounded in the maker's favour: the cash of an ask is rounded up and the cash of a bid down, per piece of a
 * rung that the order takes (a whole rung is exact, so only the two ends of an order are ever rounded). Selling the
 * other outcome is the same fill seen from the other side (`n − cash`), rounded the same way.
 *
 * ## State
 *
 * `d` is the net number of YES shares the ladder has sold (negative: NO), measured from the opening position.
 * `cash` is the cash it holds for them with pairs set aside (`C(q) − C(0) − min(q_yes, q_no)` for the LMSR, always
 * at least 0 there). The loss if the worse outcome wins is `|d| − cash` (3.4). Both are integers, and `cash` is
 * kept by the caller from each quote: with rounding on every fill the cash is the chord at `d` plus a few
 * micro-units, not a function of `d` alone (the lemma holds exactly for the rational chord; see {@link quote}).
 *
 * The vocabulary is a maker's (`server/makers/types.ts`, #408): outcome 0 is YES and 1 is NO, `sharesMicro` is signed
 * (negative: a sell), a quote's `costMicro` is signed (negative: proceeds). Nothing here imports another maker.
 * Fees are not in these numbers (section 5).
 */

/**
 * One rung (3.1): `size` micro-shares of the side's outcome, for `cost` micro-units when taken whole, so its price
 * is `cost / size`, strictly between the two knots it spans. `cost` is the ladder's own number: every fill is priced
 * from it, rounded per piece, never from the curve again.
 */
export interface Rung {
  readonly size: bigint;
  readonly cost: bigint;
}

/** A rung's price, in micro-units per micro-share. A float for display; never feed it to money. */
export function rungPrice(rung: Rung): number {
  return Number(rung.cost) / Number(rung.size);
}

/**
 * The market's rungs. `up[0]` is the YES ask just above the opening price, `up[i]` the next one above it; `down` is the
 * same for NO below it (a rung's `cost` there is the price of NO shares). `b` is the market's size parameter,
 * kept for the bound `b·ln 2`; it never changes (rule 4). A rung that is unfilled may be withdrawn, never re-priced
 * ({@link withdrawRung}), so after a withdrawal the two sides differ.
 */
export interface Ladder {
  readonly b: number;
  readonly up: readonly Rung[];
  readonly down: readonly Rung[];
}

/** Position and cash, see the module comment. The opening state is `{ d: 0n, cash: 0n }`. */
export interface LadderState {
  readonly d: bigint;
  readonly cash: bigint;
}

export type Side = 'up' | 'down';

export const OPENING: LadderState = { d: 0n, cash: 0n };

export interface LadderOptions {
  /** The step between knots in price, `0.01` for 1% (3.1). The knots are `0.5 ± j·step`. */
  step?: number;
  /** The last knot above 50%: the ladder is cut there and, mirrored, at `1 − top` (`0.99`). */
  top?: number;
}

const abs = (x: bigint): bigint => (x < 0n ? -x : x);
const larger = (x: bigint, y: bigint): bigint => (x > y ? x : y);
const smaller = (x: bigint, y: bigint): bigint => (x < y ? x : y);
const ceilDiv = (num: bigint, den: bigint): bigint => (num + den - 1n) / den;
const total = (rungs: readonly Rung[]): bigint => rungs.reduce((sum, rung) => sum + rung.size, 0n);

/**
 * `F(x) = b·ln(1 + e^{x/b})` for `x ≥ 0`, written exactly as `lib/lmsr.ts`'s `cost` evaluates it for the shares
 * `(x, 0)`: the same operations in the same order, so that the integer cost at a knot is the LMSR's to the
 * micro-unit and not within an ulp of it. (This file must not import the LMSR: a maker's maths belongs to the maker.
 * `tests/unit/ladder.test.ts` holds the two together.)
 */
function curve(x: number, b: number): number {
  const scaled = x / b;
  return b * (scaled + Math.log(1 + Math.exp(-scaled)));
}

/**
 * The ladder of a market of size `b` (`markets.b`, in micro-units; 3.1). Floats are used here and nowhere after: the
 * knots `d_j = round(b·logit p_j)` for the prices `p_j = 0.5 + j·step` up to `top`, and the cash at each, rounded up,
 * `P_j = ⌈F(d_j) − F(0)⌉`, which is `costToMicro` of one LMSR trade from the opening state to `d_j`. A rung's size is
 * the distance between two knots and its cost the difference of the two `P`, so that the cash at a knot is exactly
 * the LMSR's and the ladder's loss bound is the LMSR's (3.2). The lower half is the mirror image of the upper: the
 * same sizes and costs, priced as NO.
 *
 * Throws when `b` is so small that a rung would hold less than one micro-share.
 */
export function buildLadder(b: number, options: LadderOptions = {}): Ladder {
  if (!(b > 0) || !Number.isFinite(b)) throw new RangeError(`ladder: b must be finite and > 0, got ${b}`);
  const step = options.step ?? 0.01;
  const top = options.top ?? 0.99;
  if (!(step > 0 && step < 0.5)) throw new RangeError(`ladder: step must be in (0, 0.5), got ${step}`);
  if (!(top > 0.5 && top < 1)) throw new RangeError(`ladder: top must be in (0.5, 1), got ${top}`);
  const rungsAbove = Math.floor((top - 0.5) / step + 1e-9);
  if (rungsAbove < 1) throw new RangeError(`ladder: no knot between 0.5 and ${top} with step ${step}`);

  const opening = b * Math.log(2);
  const rungs: Rung[] = [];
  let knot = 0n;
  let cash = 0n;
  for (let j = 1; j <= rungsAbove; j += 1) {
    const p = 0.5 + j * step;
    const position = Math.round(b * Math.log(p / (1 - p)));
    if (!Number.isSafeInteger(position)) throw new RangeError(`ladder: b is too large, got ${b}`);
    const size = BigInt(position) - knot;
    if (size < 1n) throw new RangeError(`ladder: b = ${b} is too small for step ${step}: a rung would hold no share`);
    const cashHere = costToMicro(curve(position, b) - opening);
    rungs.push({ size, cost: cashHere - cash });
    knot += size;
    cash = cashHere;
  }
  return { b, up: rungs, down: rungs };
}

/**
 * `b` for the collateral `K` the creator puts in: `C(0, b) = b·ln 2 = K` (rule 4; #386). Rounded as the LMSR's maker
 * rounds it, so that a market's `b` is the same whichever maker it has: the loss bound, rounded up, is at most
 * `K`.
 */
export function bForCollateral(collateralMicro: bigint): number {
  let b = microToFloat(collateralMicro) / Math.LN2;
  for (let step = 0; step < 8 && maxLossMicro(b) > collateralMicro; step += 1) b *= 1 - Number.EPSILON;
  return b;
}

/** The ladder of a market opened with this collateral. */
export function ladderForCollateral(collateralMicro: bigint, options: LadderOptions = {}): Ladder {
  return buildLadder(bForCollateral(collateralMicro), options);
}

/** The most the maker can lose, `b·ln 2`, rounded up (3.2 (4)). Every state of every ladder of this `b` is within it. */
export function maxLossMicro(b: number): bigint {
  return costToMicro(b * Math.log(2));
}

/**
 * The reserve of the asks from price `from` up to `to`, `b·ln(to/from)`, rounded up (3.4: 98.55 from 50%, 30.74 from
 * 80%, 13.75 from 90% for `K = 100`). The closed form, in floats, to compare a ladder with; money is
 * {@link reserveMicro}.
 */
export function askReserveMicro(b: number, from: number, to: number): bigint {
  return costToMicro(b * Math.log(to / from));
}

/** How far the ladder reaches from the opening position: the shares it can sell net of YES, and net of NO. */
export function reach(ladder: Ladder): { up: bigint; down: bigint } {
  return { up: total(ladder.up), down: total(ladder.down) };
}

/** Every position a rung boundary is at, ascending, from `−reach.down` to `reach.up`, the opening position `0` included. */
export function knotPositions(ladder: Ladder): bigint[] {
  const out: bigint[] = [0n];
  let at = 0n;
  for (const rung of ladder.up) out.push((at += rung.size));
  at = 0n;
  for (const rung of ladder.down) out.unshift((at -= rung.size));
  return out;
}

/**
 * How many shares of outcome `index` can still be bought (`'buy'`) or sold (`'sell'`) against the ladder from this
 * state: buying YES or selling NO moves `d` up, buying NO or selling YES moves it down, and the ladder ends at its
 * outermost knot on each side. An order past it throws ({@link quote}).
 */
export function capacity(ladder: Ladder, state: LadderState, index: number, action: 'buy' | 'sell'): bigint {
  assertOutcome(index);
  const { up, down } = reach(ladder);
  const movesUp = (index === 0) === (action === 'buy');
  return larger(0n, movesUp ? up - state.d : state.d + down);
}

function assertOutcome(index: number): void {
  if (index !== 0 && index !== 1) throw new RangeError(`ladder: outcome must be 0 (YES) or 1 (NO), got ${index}`);
}

/** One piece of a rung that a move takes: `x` micro-shares of `rung`, and whether the move is away from the opening position. */
interface Piece {
  readonly rung: Rung;
  readonly side: Side;
  readonly x: bigint;
  readonly away: boolean;
}

/** The pieces of rungs that a move of `d` from `from` to `to` takes. Whole rungs are whole pieces; only the ends can be partial. */
function crossings(ladder: Ladder, from: bigint, to: bigint): Piece[] {
  if (from === to) return [];
  const [low, high] = from < to ? [from, to] : [to, from];
  const movesUp = to > from;
  const pieces: Piece[] = [];
  // Offsets from the opening position: the up rungs span [0, U] and the down rungs [0, D], at offset −position.
  addPieces(pieces, ladder.up, 'up', larger(low, 0n), larger(high, 0n), movesUp);
  addPieces(pieces, ladder.down, 'down', larger(-high, 0n), larger(-low, 0n), !movesUp);
  return pieces;
}

function addPieces(pieces: Piece[], rungs: readonly Rung[], side: Side, from: bigint, to: bigint, away: boolean): void {
  if (to <= from) return;
  let start = 0n;
  for (const rung of rungs) {
    const end = start + rung.size;
    const x = smaller(to, end) - larger(from, start);
    if (x > 0n) pieces.push({ rung, side, x, away });
    start = end;
  }
  if (to > start) throw new RangeError('ladder: not enough depth, the order goes past the last rung');
}

/** The cash of a piece in the YES-leg's terms, rounded up (an ask: `away`) or down (a bid: toward the opening position). */
const upLeg = (piece: Piece): bigint => ceilDiv(piece.rung.cost * piece.x, piece.rung.size);
const downLeg = (piece: Piece): bigint => (piece.rung.cost * piece.x) / piece.rung.size;

/**
 * What a trader pays for a piece (negative: receives). `own`: the trader buys or sells the outcome the rung is priced
 * in (YES on an up rung). Buying it takes the ask, rounded up; selling it fills the bid, rounded down. The other
 * outcome is the pair identity, `n − cash`, rounded the same way for the maker: buying it is selling the own one
 * and paying the rest of the pair, selling it is the reverse (3.1, 6.2).
 */
function tradePrice(piece: Piece, own: boolean, buy: boolean): bigint {
  if (own) return buy ? upLeg(piece) : -downLeg(piece);
  return buy ? piece.x - downLeg(piece) : upLeg(piece) - piece.x;
}

export interface LadderQuote {
  /** Signed, in micro-units: a buy is positive, a sell's proceeds negative. For the whole size, slippage included. */
  readonly costMicro: bigint;
  /** The state after the order. */
  readonly state: LadderState;
}

/**
 * What `sharesMicro` more shares (negative: fewer) of outcome `index` cost from this state, and the state after:
 * the order is priced through the rungs it takes (3.2, 3.3). Each piece of a rung is rounded in the maker's
 * favour, so the trader pays at least, and is paid at most, the exact chord price; the difference is under one
 * micro-unit for each of the two partial pieces at the ends (a whole rung is exact). Buying `n` and selling `n` back
 * can therefore never profit ({@link roundTripCost}); splitting an order costs at most one micro-unit more per piece.
 *
 * The cash kept for the position follows the same pieces: it rises by an ask's rounded-up cash and falls by a bid's
 * rounded-down cash, whatever outcome the order is in (a YES buy and a NO sell move it alike). Throws when the order
 * goes past the last rung: see {@link capacity}.
 */
export function quote(ladder: Ladder, state: LadderState, index: number, sharesMicro: bigint): LadderQuote {
  assertOutcome(index);
  const to = state.d + (index === 0 ? sharesMicro : -sharesMicro);
  const buy = sharesMicro > 0n;
  let costMicro = 0n;
  let cash = state.cash;
  for (const piece of crossings(ladder, state.d, to)) {
    costMicro += tradePrice(piece, (piece.side === 'up') === (index === 0), buy);
    cash += piece.away ? upLeg(piece) : -downLeg(piece);
  }
  return { costMicro, state: { d: to, cash } };
}

/**
 * What a round trip costs the trader, always at least 0 (3.3): `sharesMicro` of outcome `index` bought and sold back
 * at once, or, for a negative size, sold and bought back. Zero when the order is whole rungs; otherwise the rounding
 * of its two partial ends, at most 2 micro-units.
 */
export function roundTripCost(ladder: Ladder, state: LadderState, index: number, sharesMicro: bigint): bigint {
  const first = quote(ladder, state, index, sharesMicro);
  return first.costMicro + quote(ladder, first.state, index, -sharesMicro).costMicro;
}

/**
 * What closing by the pair costs (6.2): buy `sharesMicro` (positive) of outcome `index`, then the same number of the
 * other outcome, and redeem the pairs at exactly 1. It is the same number as {@link roundTripCost}, to the
 * micro-unit: selling and buying the other side then redeeming are the same fill.
 */
export function pairRoundTripCost(ladder: Ladder, state: LadderState, index: number, sharesMicro: bigint): bigint {
  if (sharesMicro < 0n) throw new RangeError('ladder: a pair is bought, the size must not be negative');
  const first = quote(ladder, state, index, sharesMicro);
  const second = quote(ladder, first.state, 1 - index, sharesMicro);
  return first.costMicro + second.costMicro - sharesMicro;
}

/**
 * The YES prices a taker meets at position `d`, for display (floats): the ask for a buy of YES and the bid for a sell.
 * `null` at an end of the ladder, where there is nothing to buy or nothing to sell to. On a rung below the opening
 * price the YES price is `1 −` the NO price of the rung.
 */
export function yesPrices(ladder: Ladder, d: bigint): { bid: number | null; ask: number | null } {
  const above = d >= 0n ? rungAt(ladder.up, d, 'upper') : rungAt(ladder.down, -d, 'lower');
  const below = d > 0n ? rungAt(ladder.up, d, 'lower') : rungAt(ladder.down, -d, 'upper');
  return {
    ask: above ? (d >= 0n ? rungPrice(above) : 1 - rungPrice(above)) : null,
    bid: below ? (d > 0n ? rungPrice(below) : 1 - rungPrice(below)) : null,
  };
}

/** The rung whose span contains `offset`: `start <= offset < end` for `'upper'`, `start < offset <= end` for `'lower'`. */
function rungAt(rungs: readonly Rung[], offset: bigint, edge: 'upper' | 'lower'): Rung | undefined {
  let start = 0n;
  for (const rung of rungs) {
    const end = start + rung.size;
    if (edge === 'upper' ? start <= offset && offset < end : start < offset && offset <= end) return rung;
    start = end;
  }
  return undefined;
}

/** What the maker loses if the worse outcome wins now, `|d| − cash` (3.4); negative when it is ahead. */
export function lossMicro(state: LadderState): bigint {
  return abs(state.d) - state.cash;
}

/**
 * The reserve (3.4): the most the maker can lose from this state, whatever is traded next. The loss it already
 * carries, plus, going on to either end of the ladder, `s_k·(1 − a_k)` for each ask it would still sell and the
 * same, subtracted, for each bid it would take back toward the opening position (a bid frees what the ask took).
 * The loss grows away from the opening position and shrinks toward it, so the worst case is at one of the two ends or
 * here, and the reserve is the larger of the two ends: one reserve for both sides, at most {@link maxLossMicro}, not
 * the sum of the asks above and the bids below. From the opening state it is `Σ s_k·(1 − a_k)` over one side:
 * `b·ln(2·0.99)` for a ladder cut at 99%.
 *
 * The rounding follows the fills: the cash of each remaining ask rounded up, of each bid down, as {@link quote} does
 * for an order to that end, which is the least cash any sequence of orders can leave there.
 */
export function reserveMicro(ladder: Ladder, state: LadderState): bigint {
  const { up, down } = reach(ladder);
  return larger(lossMicro(state), larger(lossAtEnd(ladder, state, up), lossAtEnd(ladder, state, -down)));
}

function lossAtEnd(ladder: Ladder, state: LadderState, end: bigint): bigint {
  let loss = lossMicro(state);
  for (const piece of crossings(ladder, state.d, end)) {
    // An ask adds what it sells above what it takes in; a bid taken back removes what it paid above what it got.
    loss += piece.away ? piece.x - upLeg(piece) : -(piece.x - downLeg(piece));
  }
  return loss;
}

/**
 * The same reserve by brute force: the loss at every position the ladder can reach by one order from this state,
 * priced through {@link quote}, and the largest. For tests, on a small `b`: it walks every micro-share.
 */
export function reserveBruteForce(ladder: Ladder, state: LadderState): bigint {
  const { up, down } = reach(ladder);
  let worst = lossMicro(state);
  for (let end = -down; end <= up; end += 1n) {
    const after = quote(ladder, state, 0, end - state.d).state;
    if (lossMicro(after) > worst) worst = lossMicro(after);
  }
  return worst;
}

/** How much of a rung is filled in this state, in micro-shares: 0 for every rung beyond the position. */
export function filledOf(ladder: Ladder, state: LadderState, side: Side, index: number): bigint {
  const rungs = side === 'up' ? ladder.up : ladder.down;
  const rung = rungs[index];
  if (!rung) throw new RangeError(`ladder: no ${side} rung ${index}`);
  const start = total(rungs.slice(0, index));
  const offset = side === 'up' ? state.d : -state.d;
  return larger(0n, smaller(rung.size, offset - start));
}

/**
 * The ladder without an unfilled rung (3.4): a rung that holds no shares in this state may go; a rung that has been
 * filled, even in part, stays, and so does every bid (it is a filled rung). It removes a future sale, so the worst
 * case can only fall, by at most `s_k·(1 − a_k)` of the rung; the position and the cash are as they were. Prices do not
 * move: a withdrawn rung leaves a gap that the next rung's price fills, which is for the caller to decide whether it
 * wants (7.1 is a later step).
 */
export function withdrawRung(ladder: Ladder, state: LadderState, side: Side, index: number): Ladder {
  if (filledOf(ladder, state, side, index) > 0n) {
    throw new RangeError(`ladder: ${side} rung ${index} has been filled and stays`);
  }
  const keep = (rungs: readonly Rung[]) => rungs.filter((_, i) => i !== index);
  return side === 'up' ? { ...ladder, up: keep(ladder.up) } : { ...ladder, down: keep(ladder.down) };
}
