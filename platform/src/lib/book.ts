import { costToMicro, microToFloat } from '@/lib/money';

/**
 * A book of levels that reproduces the LMSR at its level boundaries (issue #219, `specs/market-maker.md`, sections 3
 * and 9 step 5). Pure functions over integers: no storage, no accounts, no engine. A book is meant to be the market
 * maker that follows the LMSR (#219); this is the maths it will price with, written and tested first.
 *
 * ## The idea (3.1, 3.2)
 *
 * With `d = q_yes − q_no` the LMSR's cash is `F(|d|) − F(0)` with `F(x) = b·ln(1 + e^{x/b})`, once matched YES and NO
 * pairs are set aside (a pair is worth exactly 1: the pair identity, 3.1 and 6.2). A book replaces the curve by
 * levels. Level `k` sells `s_k` shares between two level boundaries for the curve's cost between them, `c_k`, at the
 * constant price `a_k = c_k / s_k`. Above the opening price the levels are asks for YES, below it asks for NO (the
 * mirror image); a filled level is a bid for the same shares at the same price. Matching is by price, so the filled
 * levels always form a prefix and the position `d` says which they are. The maker's cash at a level boundary is the
 * LMSR's; between level boundaries it is the chord, which lies on or above the curve; so the loss is at most the LMSR's
 * at the same `d`, at most `b·ln 2`.
 *
 * ## Units and rounding (section 4, rule 2; 3.3)
 *
 * Money is `bigint` micro-units and shares are `bigint` micro-shares. The only floats are in {@link buildBook}, which
 * runs once when a market opens and stores integers; after that a fill is integer arithmetic on stored levels. Every
 * fill is rounded in the maker's favour: the cash of an ask is rounded up and the cash of a bid down, per piece of a
 * level that the order takes (a whole level is exact, so only the two ends of an order are ever rounded). Selling the
 * other outcome is the same fill seen from the other side (`n − cash`), rounded the same way.
 *
 * ## State
 *
 * `d` is the net number of YES shares the book has sold (negative: NO), measured from the opening position.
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
 * One level (3.1): `size` micro-shares of the side's outcome, for `cost` micro-units when taken whole, so its price
 * is `cost / size`, strictly between the two level boundaries it spans. `cost` is the book's own number: every fill is
 * priced from it, rounded per piece, never from the curve again.
 */
export interface Level {
  readonly size: bigint;
  readonly cost: bigint;
}

/** A level's price, in micro-units per micro-share. A float for display; never feed it to money. */
export function levelPrice(level: Level): number {
  return Number(level.cost) / Number(level.size);
}

/**
 * The market's levels. `up[0]` is the YES ask just above the opening price, `up[i]` the next one above it; `down` is
 * the same for NO below it (a level's `cost` there is the price of NO shares). `b` is the market's size parameter,
 * kept for the bound `b·ln 2`; it never changes (rule 4). A level that is unfilled may be withdrawn, never re-priced
 * ({@link withdrawLevel}), so after a withdrawal the two sides differ.
 */
export interface Book {
  readonly b: number;
  readonly up: readonly Level[];
  readonly down: readonly Level[];
  /**
   * The most levels one order may take a piece of ({@link orderRoom}); no limit when absent, which is what a book is
   * built with (an order may walk the whole book, past which it is refused). Only a book stored with a cap, by an earlier
   * form, has one, and a market keeps what it opened with.
   */
  readonly maxLevels?: number;
}

/** Position and cash, see the module comment. The opening state is `{ d: 0n, cash: 0n }`. */
export interface BookState {
  readonly d: bigint;
  readonly cash: bigint;
}

export type Side = 'up' | 'down';

export const OPENING: BookState = { d: 0n, cash: 0n };

/**
 * What a market's book is built with unless told otherwise. The numbers come from the seeded simulation of #219
 * (`npm run sim:book`, `scripts/sim-book.ts`, 200 markets): uniform steps of 0.1% in price are the coarsest that keep
 * the gap to the LMSR (0.27 basis points of a fill on average, 3.6 at the 99th percentile) within the targets (1 and
 * 10). An order has no cap of levels: it may walk the whole book, to 99% or 1%.
 */
export const BOOK_DEFAULTS = { step: 0.001, top: 0.99 } as const;

export interface BookOptions {
  /** The step between level boundaries in price, `0.001` for 0.1% (3.1). The level boundaries are `0.5 ± j·step`. */
  step?: number;
  /** The last level boundary above 50%: the book is cut there and, mirrored, at `1 − top` (`0.99`). */
  top?: number;
  /** The most levels one order may take a piece of; none by default. */
  maxLevels?: number;
}

const abs = (x: bigint): bigint => (x < 0n ? -x : x);
const larger = (x: bigint, y: bigint): bigint => (x > y ? x : y);
const smaller = (x: bigint, y: bigint): bigint => (x < y ? x : y);
const ceilDiv = (num: bigint, den: bigint): bigint => (num + den - 1n) / den;
const total = (levels: readonly Level[]): bigint => levels.reduce((sum, level) => sum + level.size, 0n);

/**
 * `F(x) = b·ln(1 + e^{x/b})` for `x ≥ 0`, written exactly as `lib/lmsr.ts`'s `cost` evaluates it for the shares
 * `(x, 0)`: the same operations in the same order, so that the integer cost at a level boundary is the LMSR's to the
 * micro-unit and not within an ulp of it. (This file must not import the LMSR: a maker's maths belongs to the maker.
 * `tests/unit/book.test.ts` holds the two together.)
 */
function curve(x: number, b: number): number {
  const scaled = x / b;
  return b * (scaled + Math.log(1 + Math.exp(-scaled)));
}

/**
 * The book of a market of size `b` (`markets.b`, in micro-units; 3.1). Floats are used here and nowhere after: the
 * level boundaries `d_j = round(b·logit p_j)` for the prices `p_j = 0.5 + j·step` up to `top`, and the cash at each,
 * rounded up, `P_j = ⌈F(d_j) − F(0)⌉`, which is `costToMicro` of one LMSR trade from the opening state to `d_j`. A
 * level's size is the distance between two level boundaries and its cost the difference of the two `P`, so that the
 * cash at a level boundary is exactly the LMSR's and the book's loss bound is the LMSR's (3.2). The lower half is the
 * mirror image of the upper: the same sizes and costs, priced as NO.
 *
 * Throws when `b` is so small that a level would hold less than one micro-share.
 */
export function buildBook(b: number, options: BookOptions = {}): Book {
  if (!(b > 0) || !Number.isFinite(b)) throw new RangeError(`book: b must be finite and > 0, got ${b}`);
  const step = options.step ?? BOOK_DEFAULTS.step;
  const top = options.top ?? BOOK_DEFAULTS.top;
  const maxLevels = options.maxLevels;
  if (!(step > 0 && step < 0.5)) throw new RangeError(`book: step must be in (0, 0.5), got ${step}`);
  if (!(top > 0.5 && top < 1)) throw new RangeError(`book: top must be in (0.5, 1), got ${top}`);
  if (maxLevels !== undefined && (!Number.isInteger(maxLevels) || maxLevels < 1)) {
    throw new RangeError(`book: maxLevels must be a whole number of at least 1, got ${maxLevels}`);
  }
  const levelsAbove = Math.floor((top - 0.5) / step + 1e-9);
  if (levelsAbove < 1) throw new RangeError(`book: no level boundary between 0.5 and ${top} with step ${step}`);

  const opening = b * Math.log(2);
  const levels: Level[] = [];
  let boundary = 0n;
  let cash = 0n;
  for (let j = 1; j <= levelsAbove; j += 1) {
    const p = 0.5 + j * step;
    const position = Math.round(b * Math.log(p / (1 - p)));
    if (!Number.isSafeInteger(position)) throw new RangeError(`book: b is too large, got ${b}`);
    const size = BigInt(position) - boundary;
    if (size < 1n) throw new RangeError(`book: b = ${b} is too small for step ${step}: a level would hold no share`);
    const cashHere = costToMicro(curve(position, b) - opening);
    levels.push({ size, cost: cashHere - cash });
    boundary += size;
    cash = cashHere;
  }
  return maxLevels === undefined ? { b, up: levels, down: levels } : { b, up: levels, down: levels, maxLevels };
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

/** The book of a market opened with this collateral. */
export function bookForCollateral(collateralMicro: bigint, options: BookOptions = {}): Book {
  return buildBook(bForCollateral(collateralMicro), options);
}

/** The most the maker can lose, `b·ln 2`, rounded up (3.2 (4)). Every state of every book of this `b` is within it. */
export function maxLossMicro(b: number): bigint {
  return costToMicro(b * Math.log(2));
}

/**
 * The reserve of the asks from price `from` up to `to`, `b·ln(to/from)`, rounded up (3.4: 98.55 from 50%, 30.74 from
 * 80%, 13.75 from 90% for `K = 100`). The closed form, in floats, to compare a book with; money is
 * {@link reserveMicro}.
 */
export function askReserveMicro(b: number, from: number, to: number): bigint {
  return costToMicro(b * Math.log(to / from));
}

/** How far the book reaches from the opening position: the shares it can sell net of YES, and net of NO. */
export function reach(book: Book): { up: bigint; down: bigint } {
  return { up: total(book.up), down: total(book.down) };
}

/**
 * Every position a level boundary is at, ascending, from `−reach.down` to `reach.up`, the opening position `0`
 * included.
 */
export function boundaryPositions(book: Book): bigint[] {
  const out: bigint[] = [0n];
  let at = 0n;
  for (const level of book.up) out.push((at += level.size));
  at = 0n;
  for (const level of book.down) out.unshift((at -= level.size));
  return out;
}

/**
 * How many shares of outcome `index` can still be bought (`'buy'`) or sold (`'sell'`) against the book from this
 * state: buying YES or selling NO moves `d` up, buying NO or selling YES moves it down, and the book ends at its
 * outermost level boundary on each side. An order past it throws ({@link quote}).
 */
export function capacity(book: Book, state: BookState, index: number, action: 'buy' | 'sell'): bigint {
  assertOutcome(index);
  const { up, down } = reach(book);
  const movesUp = (index === 0) === (action === 'buy');
  return larger(0n, movesUp ? up - state.d : state.d + down);
}

/**
 * How many shares of outcome `index` one order can buy (`'buy'`) or sell (`'sell'`) from this position, and what
 * stops it: the end of the book (`'end'`, {@link capacity}) or the book's cap of levels for one order (`'cap'`,
 * `maxLevels`: an order takes a piece of at most that many levels, the partial ones at its two ends included). The
 * cap is where the cost of an order is bounded: it reads and adds up at most `maxLevels` levels, however large it is.
 * With no cap, or when the end is nearer, it is the end.
 */
export function orderRoom(
  book: Book,
  d: bigint,
  index: number,
  action: 'buy' | 'sell',
): { room: bigint; by: 'end' | 'cap' } {
  const end = capacity(book, { d, cash: 0n }, index, action);
  const cap = book.maxLevels;
  if (cap === undefined) return { room: end, by: 'end' };
  const at = boundaryPositions(book);
  const movesUp = (index === 0) === (action === 'buy');
  let room: bigint;
  if (movesUp) {
    // The first boundary above `d` ends the level `d` is in; the order takes `cap` levels from there.
    let i = 0;
    while (i + 1 < at.length && at[i + 1] <= d) i += 1;
    room = at[Math.min(i + cap, at.length - 1)] - d;
  } else {
    let j = at.length - 1;
    while (j > 0 && at[j - 1] >= d) j -= 1;
    room = d - at[Math.max(j - cap, 0)];
  }
  return room < end ? { room: larger(0n, room), by: 'cap' } : { room: end, by: 'end' };
}

function assertOutcome(index: number): void {
  if (index !== 0 && index !== 1) throw new RangeError(`book: outcome must be 0 (YES) or 1 (NO), got ${index}`);
}

/**
 * One piece of a level that a move takes: `x` micro-shares of `level`, and whether the move is away from the opening
 * position.
 */
interface Piece {
  readonly level: Level;
  readonly side: Side;
  readonly x: bigint;
  readonly away: boolean;
}

/**
 * The pieces of levels that a move of `d` from `from` to `to` takes. Whole levels are whole pieces; only the ends can
 * be partial.
 */
function crossings(book: Book, from: bigint, to: bigint): Piece[] {
  if (from === to) return [];
  const [low, high] = from < to ? [from, to] : [to, from];
  const movesUp = to > from;
  const pieces: Piece[] = [];
  // Offsets from the opening position: the up levels span [0, U] and the down levels [0, D], at offset −position.
  addPieces(pieces, book.up, 'up', larger(low, 0n), larger(high, 0n), movesUp);
  addPieces(pieces, book.down, 'down', larger(-high, 0n), larger(-low, 0n), !movesUp);
  return pieces;
}

function addPieces(
  pieces: Piece[],
  levels: readonly Level[],
  side: Side,
  from: bigint,
  to: bigint,
  away: boolean,
): void {
  if (to <= from) return;
  let start = 0n;
  for (const level of levels) {
    const end = start + level.size;
    const x = smaller(to, end) - larger(from, start);
    if (x > 0n) pieces.push({ level, side, x, away });
    start = end;
  }
  if (to > start) throw new RangeError('book: not enough depth, the order goes past the last level');
}

/** The cash of a piece in the YES-leg's terms, rounded up (an ask: `away`) or down (a bid: toward the opening position). */
const upLeg = (piece: Piece): bigint => ceilDiv(piece.level.cost * piece.x, piece.level.size);
const downLeg = (piece: Piece): bigint => (piece.level.cost * piece.x) / piece.level.size;

/**
 * What a trader pays for a piece (negative: receives). `own`: the trader buys or sells the outcome the level is priced
 * in (YES on an up level). Buying it takes the ask, rounded up; selling it fills the bid, rounded down. The other
 * outcome is the pair identity, `n − cash`, rounded the same way for the maker: buying it is selling the own one
 * and paying the rest of the pair, selling it is the reverse (3.1, 6.2).
 */
function tradePrice(piece: Piece, own: boolean, buy: boolean): bigint {
  if (own) return buy ? upLeg(piece) : -downLeg(piece);
  return buy ? piece.x - downLeg(piece) : upLeg(piece) - piece.x;
}

export interface BookQuote {
  /** Signed, in micro-units: a buy is positive, a sell's proceeds negative. For the whole size, slippage included. */
  readonly costMicro: bigint;
  /** The state after the order. */
  readonly state: BookState;
}

/**
 * What `sharesMicro` more shares (negative: fewer) of outcome `index` cost from this state, and the state after:
 * the order is priced through the levels it takes (3.2, 3.3). Each piece of a level is rounded in the maker's
 * favour, so the trader pays at least, and is paid at most, the exact chord price; the difference is under one
 * micro-unit for each of the two partial pieces at the ends (a whole level is exact). Buying `n` and selling `n` back
 * can therefore never profit ({@link roundTripCost}); splitting an order costs at most one micro-unit more per piece.
 *
 * The cash kept for the position follows the same pieces: it rises by an ask's rounded-up cash and falls by a bid's
 * rounded-down cash, whatever outcome the order is in (a YES buy and a NO sell move it alike). Throws when the order
 * goes past the last level: see {@link capacity}.
 */
export function quote(book: Book, state: BookState, index: number, sharesMicro: bigint): BookQuote {
  assertOutcome(index);
  const to = state.d + (index === 0 ? sharesMicro : -sharesMicro);
  const buy = sharesMicro > 0n;
  let costMicro = 0n;
  let cash = state.cash;
  for (const piece of crossings(book, state.d, to)) {
    costMicro += tradePrice(piece, (piece.side === 'up') === (index === 0), buy);
    cash += piece.away ? upLeg(piece) : -downLeg(piece);
  }
  return { costMicro, state: { d: to, cash } };
}

/**
 * What a round trip costs the trader, always at least 0 (3.3): `sharesMicro` of outcome `index` bought and sold back
 * at once, or, for a negative size, sold and bought back. Zero when the order is whole levels; otherwise the rounding
 * of its two partial ends, at most 2 micro-units.
 */
export function roundTripCost(book: Book, state: BookState, index: number, sharesMicro: bigint): bigint {
  const first = quote(book, state, index, sharesMicro);
  return first.costMicro + quote(book, first.state, index, -sharesMicro).costMicro;
}

/**
 * What closing by the pair costs (6.2): buy `sharesMicro` (positive) of outcome `index`, then the same number of the
 * other outcome, and redeem the pairs at exactly 1. It is the same number as {@link roundTripCost}, to the
 * micro-unit: selling and buying the other side then redeeming are the same fill.
 */
export function pairRoundTripCost(book: Book, state: BookState, index: number, sharesMicro: bigint): bigint {
  if (sharesMicro < 0n) throw new RangeError('book: a pair is bought, the size must not be negative');
  const first = quote(book, state, index, sharesMicro);
  const second = quote(book, first.state, 1 - index, sharesMicro);
  return first.costMicro + second.costMicro - sharesMicro;
}

/**
 * The YES prices a taker meets at position `d`, for display (floats): the ask for a buy of YES and the bid for a sell.
 * `null` at an end of the book, where there is nothing to buy or nothing to sell to. On a level below the opening
 * price the YES price is `1 −` the NO price of the level.
 */
export function yesPrices(book: Book, d: bigint): { bid: number | null; ask: number | null } {
  const above = d >= 0n ? levelAt(book.up, d, 'upper') : levelAt(book.down, -d, 'lower');
  const below = d > 0n ? levelAt(book.up, d, 'lower') : levelAt(book.down, -d, 'upper');
  return {
    ask: above ? (d >= 0n ? levelPrice(above) : 1 - levelPrice(above)) : null,
    bid: below ? (d > 0n ? levelPrice(below) : 1 - levelPrice(below)) : null,
  };
}

/** The level whose span contains `offset`: `start <= offset < end` for `'upper'`, `start < offset <= end` for `'lower'`. */
function levelAt(levels: readonly Level[], offset: bigint, edge: 'upper' | 'lower'): Level | undefined {
  let start = 0n;
  for (const level of levels) {
    const end = start + level.size;
    if (edge === 'upper' ? start <= offset && offset < end : start < offset && offset <= end) return level;
    start = end;
  }
  return undefined;
}

/** What the maker loses if the worse outcome wins now, `|d| − cash` (3.4); negative when it is ahead. */
export function lossMicro(state: BookState): bigint {
  return abs(state.d) - state.cash;
}

/**
 * The reserve (3.4): the most the maker can lose from this state, whatever is traded next. The loss it already
 * carries, plus, going on to either end of the book, `s_k·(1 − a_k)` for each ask it would still sell and the
 * same, subtracted, for each bid it would take back toward the opening position (a bid frees what the ask took).
 * The loss grows away from the opening position and shrinks toward it, so the worst case is at one of the two ends or
 * here, and the reserve is the larger of the two ends: one reserve for both sides, at most {@link maxLossMicro}, not
 * the sum of the asks above and the bids below. From the opening state it is `Σ s_k·(1 − a_k)` over one side:
 * `b·ln(2·0.99)` for a book cut at 99%.
 *
 * The rounding follows the fills: the cash of each remaining ask rounded up, of each bid down, as {@link quote} does
 * for an order to that end, which is the least cash any sequence of orders can leave there.
 */
export function reserveMicro(book: Book, state: BookState): bigint {
  const { up, down } = reach(book);
  return larger(lossMicro(state), larger(lossAtEnd(book, state, up), lossAtEnd(book, state, -down)));
}

function lossAtEnd(book: Book, state: BookState, end: bigint): bigint {
  let loss = lossMicro(state);
  for (const piece of crossings(book, state.d, end)) {
    // An ask adds what it sells above what it takes in; a bid taken back removes what it paid above what it got.
    loss += piece.away ? piece.x - upLeg(piece) : -(piece.x - downLeg(piece));
  }
  return loss;
}

/**
 * The same reserve by brute force: the loss at every position the book can reach by one order from this state,
 * priced through {@link quote}, and the largest. For tests, on a small `b`: it walks every micro-share.
 */
export function reserveBruteForce(book: Book, state: BookState): bigint {
  const { up, down } = reach(book);
  let worst = lossMicro(state);
  for (let end = -down; end <= up; end += 1n) {
    const after = quote(book, state, 0, end - state.d).state;
    if (lossMicro(after) > worst) worst = lossMicro(after);
  }
  return worst;
}

/** How much of a level is filled in this state, in micro-shares: 0 for every level beyond the position. */
export function filledOf(book: Book, state: BookState, side: Side, index: number): bigint {
  const levels = side === 'up' ? book.up : book.down;
  const level = levels[index];
  if (!level) throw new RangeError(`book: no ${side} level ${index}`);
  const start = total(levels.slice(0, index));
  const offset = side === 'up' ? state.d : -state.d;
  return larger(0n, smaller(level.size, offset - start));
}

/**
 * The book without an unfilled level (3.4): a level that holds no shares in this state may go; a level that has been
 * filled, even in part, stays, and so does every bid (it is a filled level). It removes a future sale, so the worst
 * case can only fall, by at most `s_k·(1 − a_k)` of the level; the position and the cash are as they were. Prices do
 * not move: a withdrawn level leaves a gap that the next level's price fills, which is for the caller to decide whether
 * it wants (7.1 is a later step).
 */
export function withdrawLevel(book: Book, state: BookState, side: Side, index: number): Book {
  if (filledOf(book, state, side, index) > 0n) {
    throw new RangeError(`book: ${side} level ${index} has been filled and stays`);
  }
  const keep = (levels: readonly Level[]) => levels.filter((_, i) => i !== index);
  return side === 'up' ? { ...book, up: keep(book.up) } : { ...book, down: keep(book.down) };
}
