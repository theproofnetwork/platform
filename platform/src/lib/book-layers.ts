import { costToMicro } from '@/lib/money';
import { maxLossMicro, type Level } from '@/lib/book';
import { BeyondBookError, bookValue, type Exact } from '@/lib/book-order';

/**
 * Layers of the book, the maker's standing offers once some of them have faded and come back (issue #219,
 * `specs/market-maker.md` 3.4, 4 and 7.1). Pure functions over integers: no storage, no accounts, no engine.
 *
 * ## A layer
 *
 * A layer is the book of `lib/book.ts` with a position of its own: two arrays of levels around the layer's anchor
 * (the asks above it, the bids below it, as NO asks), the shares `d` it has net sold of YES (negative: of NO), and the
 * levels it has faded. Layer 0 is the book of the opening (anchor 50%). A re-anchor adds a layer anchored at the price
 * of the day, with a depth `b'` of its own, sized so that its worst loss is the reserve it is given (7.1).
 *
 * ## What a layer holds and what it can lose
 *
 * Its cash is the chord through its posted levels at `d` ({@link layerCash}), a function of `d` and of the levels it
 * has posted: a level that is unfilled can be taken out or put back without changing it. The loss if YES wins is
 * `max(d, 0) − cash`, if NO wins `max(−d, 0) − cash`. Each is increasing in the distance from the anchor, because
 * every level costs less than it sells, so its worst case is at one end of the layer, whatever `d` is now:
 * `max(U, D)` with `U = Σ (size − cost)` over the posted up levels and `D` over the down levels ({@link layerReserve}).
 * This is the one reserve of 3.4, as a sum: exposure now plus what the posted levels could still add. A fill moves
 * `d` and changes neither sum; only a fade, a return or a re-anchor changes them.
 *
 * ## What the maker holds and what it can lose
 *
 * The pool is `K + Σ cash_i + q_yes − Σ max(d_i, 0)`, `K` the collateral, `q` the outstanding shares: the pair identity
 * made exact for layers (a redeemed pair takes one unit from each count and one from the pool, whatever the layers
 * hold). If YES wins the maker ends with `K + Σ cash_i − Σ max(d_i, 0)`, if NO wins with the same for NO. So its worst
 * loss is `max(ΣU, ΣD)` over all layers ({@link worstLoss}), and the budget of 7.1 is that number at most `K`.
 *
 * ## Trading
 *
 * The maker's offers are the layers' offers merged by price (best first, a tie to the lower layer): what a taker meets,
 * and what `lib/matching.ts` merges with the resting orders. An order takes them in that order; each layer's own offers
 * are taken in its position order, so a layer's `d` stays a position along its posted levels. Its cost is the change of
 * the pool, rounded up once, as the book's orders are (`lib/book-order.ts`), so with one layer it is the same number.
 */

export type Side = 'up' | 'down';
export type Direction = 'up' | 'down';

export interface Shelf {
  readonly up: readonly Level[];
  readonly down: readonly Level[];
}

export interface Layer {
  /** 0 for the book of the opening, then 1, 2, … in the order of the re-anchors. Never reused. */
  readonly id: number;
  /** The price it was anchored at, in whole percent: 50 for the opening book. */
  readonly anchorTicks: number;
  /** Its size parameter, in micro-units (the market's `b` for layer 0). Fixed for life (rule 4). */
  readonly b: number;
  /** Posted asks above the anchor, in position order. */
  readonly up: readonly Level[];
  /** Posted levels below it (NO asks, so bids for YES), in position order outward. */
  readonly down: readonly Level[];
  /** Levels that faded and may return at the old state (7.1). A re-anchor retires the ones it replaces. */
  readonly shelf: Shelf;
  /** Net micro-shares of YES this layer has sold, negative for NO. Layer 0's is `q_yes − q_no − Σ others`. */
  readonly d: bigint;
  /**
   * A layer that only holds inventory: what older layers sold, folded together by a consolidation (7.1, {@link
   * residualLayers}). It offers nothing, neither to sell nor to buy back, so its position and cash never move.
   */
  readonly frozen?: boolean;
}

export const EMPTY_SHELF: Shelf = { up: [], down: [] };

// ---------------------------------------------------------------------------
// exact arithmetic
// ---------------------------------------------------------------------------

/** A rational `n / d`, `d > 0`. Not reduced: a handful of terms are ever added. */
export interface Rat {
  readonly n: bigint;
  readonly d: bigint;
}

export const ratOf = (whole: bigint): Rat => ({ n: whole, d: 1n });
export const ratFromExact = (e: Exact): Rat => ({ n: e.whole * e.den + e.num, d: e.den });
export const ratAdd = (a: Rat, b: Rat): Rat => ({ n: a.n * b.d + b.n * a.d, d: a.d * b.d });
export const ratSub = (a: Rat, b: Rat): Rat => ({ n: a.n * b.d - b.n * a.d, d: a.d * b.d });
/** `⌈a⌉`. */
export function ratCeil(a: Rat): bigint {
  const q = a.n / a.d;
  return a.n % a.d !== 0n && a.n > 0n ? q + 1n : q;
}
/** `⌊a⌋`. */
export function ratFloor(a: Rat): bigint {
  const q = a.n / a.d;
  return a.n % a.d !== 0n && a.n < 0n ? q - 1n : q;
}
export const ratToNumber = (a: Rat): number => Number(a.n) / Number(a.d);

const larger = (x: bigint, y: bigint): bigint => (x > y ? x : y);
const smaller = (x: bigint, y: bigint): bigint => (x < y ? x : y);

// ---------------------------------------------------------------------------
// one layer
// ---------------------------------------------------------------------------

export function totalSize(levels: readonly Level[]): bigint {
  return levels.reduce((sum, level) => sum + level.size, 0n);
}

/** `Σ (size − cost)` of whole levels: what the maker loses if every one is sold and the outcome it sold wins. */
export function sideReserve(levels: readonly Level[]): bigint {
  return levels.reduce((sum, level) => sum + level.size - level.cost, 0n);
}

/**
 * What a layer can lose, whatever is traded next: `max(U, D)` (see the module comment). The same number as `reserveMicro`
 * of `lib/book.ts` for a layer that has no fade in it and rounds nothing between its levels (a test holds the two together).
 */
export function layerReserve(layer: Pick<Layer, 'up' | 'down'>): bigint {
  return larger(sideReserve(layer.up), sideReserve(layer.down));
}

/** The layer's cash at its position, exactly: the chord through its posted levels. Throws past the last level. */
export function layerCash(layer: Layer): Rat {
  const book = { b: layer.b, up: layer.up, down: layer.down };
  const e = bookValue(book, layer.d >= 0n ? [layer.d, 0n] : [0n, -layer.d]);
  return ratFromExact(e);
}

/** The shares of one outcome a layer is short: `max(d, 0)` of YES, `max(−d, 0)` of NO. */
export const shortYes = (layer: Pick<Layer, 'd'>): bigint => larger(layer.d, 0n);
export const shortNo = (layer: Pick<Layer, 'd'>): bigint => larger(-layer.d, 0n);

/** How much of a posted level is filled by a position: 0 for a level wholly beyond it. */
export function filledAmount(layer: Layer, side: Side, index: number): bigint {
  const levels = side === 'up' ? layer.up : layer.down;
  const level = levels[index];
  if (!level) throw new RangeError(`layers: no ${side} level ${index}`);
  const start = totalSize(levels.slice(0, index));
  const offset = side === 'up' ? layer.d : -layer.d;
  return larger(0n, smaller(level.size, offset - start));
}

/** How many levels of a side a position has filled in part or whole: they are the first ones, and they never fade. */
export function filledCount(levels: readonly Level[], offset: bigint): number {
  let start = 0n;
  let count = 0;
  for (const level of levels) {
    if (offset <= start) break;
    count += 1;
    start += level.size;
  }
  return count;
}

// ---------------------------------------------------------------------------
// the levels a layer offers
// ---------------------------------------------------------------------------

/**
 * A stretch of a layer in position order, with the YES price `num / den` it sells or buys at: an up level at
 * `cost / size`, a down level (priced in NO) at `1 − cost / size`.
 */
interface Stretch {
  readonly lo: bigint;
  readonly hi: bigint;
  readonly side: Side;
  readonly index: number;
  readonly num: bigint;
  readonly den: bigint;
}

function stretchesOf(layer: Layer): Stretch[] {
  const out: Stretch[] = [];
  let at = 0n;
  layer.down.forEach((level, index) => {
    out.unshift({
      lo: -(at + level.size),
      hi: -at,
      side: 'down',
      index,
      num: level.size - level.cost,
      den: level.size,
    });
    at += level.size;
  });
  at = 0n;
  layer.up.forEach((level, index) => {
    out.push({ lo: at, hi: at + level.size, side: 'up', index, num: level.cost, den: level.size });
    at += level.size;
  });
  return out;
}

/** What a taker meets: `sizeMicro` at the YES price `priceNum / priceDen`, from layer `layer` (an index into the layers). */
export interface Offer {
  readonly layer: number;
  readonly side: Side;
  readonly sizeMicro: bigint;
  readonly priceNum: bigint;
  readonly priceDen: bigint;
}

/** One layer's offers in the direction a taker moves its position, best first as the layer lists them. */
function layerOffers(layer: Layer, index: number, direction: Direction): Offer[] {
  if (layer.frozen) return [];
  const all = stretchesOf(layer);
  const out: Offer[] = [];
  if (direction === 'up') {
    for (const s of all) {
      if (s.hi <= layer.d) continue;
      out.push({
        layer: index,
        side: s.side,
        sizeMicro: s.hi - larger(s.lo, layer.d),
        priceNum: s.num,
        priceDen: s.den,
      });
    }
  } else {
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const s = all[i];
      if (s.lo >= layer.d) continue;
      out.push({
        layer: index,
        side: s.side,
        sizeMicro: smaller(s.hi, layer.d) - s.lo,
        priceNum: s.num,
        priceDen: s.den,
      });
    }
  }
  return out;
}

/** Whether `a` is strictly better for a taker moving `direction`: a lower YES price going up, a higher one going down. */
function better(direction: Direction, a: Offer, b: Offer): boolean {
  const left = a.priceNum * b.priceDen;
  const right = b.priceNum * a.priceDen;
  return direction === 'up' ? left < right : left > right;
}

/**
 * The maker's offers, merged by price: what a taker moving the position `direction` meets, best price first, a tie to the
 * lower layer. Each layer's own offers keep their order (a layer's position runs along its levels), so the merge is a
 * walk over the heads of the layers' lists. With one layer it is that layer's list.
 */
export function offersOf(layers: readonly Layer[], direction: Direction): Offer[] {
  const lists = layers.map((layer, i) => layerOffers(layer, i, direction));
  const at = lists.map(() => 0);
  const out: Offer[] = [];
  for (;;) {
    let pick = -1;
    for (let i = 0; i < lists.length; i += 1) {
      while (at[i] < lists[i].length && lists[i][at[i]].sizeMicro === 0n) at[i] += 1;
      if (at[i] >= lists[i].length) continue;
      if (pick < 0 || better(direction, lists[i][at[i]], lists[pick][at[pick]])) pick = i;
    }
    if (pick < 0) return out;
    out.push(lists[pick][at[pick]]);
    at[pick] += 1;
  }
}

/** The YES price a taker would meet first going `direction`, as a float for display; `null` when nothing is offered. */
export function bestPrice(layers: readonly Layer[], direction: Direction): number | null {
  const first = offersOf(layers, direction)[0];
  return first ? Number(first.priceNum) / Number(first.priceDen) : null;
}

// ---------------------------------------------------------------------------
// what the maker holds
// ---------------------------------------------------------------------------

/** The outstanding shares of each outcome. */
export interface Shares {
  readonly yes: bigint;
  readonly no: bigint;
}

/**
 * The pool, exactly: `K + Σ cash_i + q_yes − Σ max(d_i, 0)`. `K` is the collateral that the book was sized for,
 * {@link maxLossMicro} of the market's `b`.
 */
export function poolExact(collateral: bigint, layers: readonly Layer[], q: Shares): Rat {
  let sum = ratOf(collateral + q.yes);
  for (const layer of layers) {
    sum = ratAdd(sum, layerCash(layer));
    sum = ratSub(sum, ratOf(shortYes(layer)));
  }
  return sum;
}

/** The pool rounded up, in micro-units: what the maker's account holds for this state (plus rounding dust). */
export const poolMicro = (collateral: bigint, layers: readonly Layer[], q: Shares): bigint =>
  ratCeil(poolExact(collateral, layers, q));

/** The positions of the layers must add up to the net share count: `Σ d_i = q_yes − q_no`. */
export function positionsConsistent(layers: readonly Layer[], q: Shares): boolean {
  return layers.reduce((sum, layer) => sum + layer.d, 0n) === q.yes - q.no;
}

/** What the maker loses if the worse outcome wins and every posted level is sold: `max(ΣU, ΣD)` over the layers. */
export function worstLoss(layers: readonly Layer[]): bigint {
  const up = layers.reduce((sum, layer) => sum + sideReserve(layer.up), 0n);
  const down = layers.reduce((sum, layer) => sum + sideReserve(layer.down), 0n);
  return larger(up, down);
}

/** The loss the maker carries now, if the worse outcome wins, rounded up; at least 0. */
export function lossNow(layers: readonly Layer[]): bigint {
  let yes = ratOf(0n);
  let no = ratOf(0n);
  for (const layer of layers) {
    const cash = layerCash(layer);
    yes = ratAdd(yes, ratSub(ratOf(shortYes(layer)), cash));
    no = ratAdd(no, ratSub(ratOf(shortNo(layer)), cash));
  }
  const worse = ratCeil(yes) > ratCeil(no) ? ratCeil(yes) : ratCeil(no);
  return worse > 0n ? worse : 0n;
}

/** The budget of 7.1: what the maker may lose in all, the collateral its `b` was sized for. */
export const budgetOf = (b: number): bigint => maxLossMicro(b);

// ---------------------------------------------------------------------------
// trading
// ---------------------------------------------------------------------------

export interface LayeredQuote {
  /** Signed, in micro-units: a buy is positive, a sale's proceeds negative; rounded up once. */
  readonly costMicro: bigint;
  readonly layers: Layer[];
  readonly q: Shares;
}

/**
 * What `sharesMicro` more shares (negative: fewer) of outcome `index` (0 YES, 1 NO) cost, and the state after. Buying
 * YES or selling NO moves the position up and takes the best asks; selling YES or buying NO moves it down and takes the
 * best bids. The cost is the change of the pool, rounded up once. Throws {@link BeyondBookError} when the offers run out.
 */
export function quoteLayers(
  collateral: bigint,
  layers: readonly Layer[],
  q: Shares,
  index: number,
  sharesMicro: bigint,
): LayeredQuote {
  if (index !== 0 && index !== 1) throw new RangeError(`layers: outcome must be 0 (YES) or 1 (NO), got ${index}`);
  const after: Shares = index === 0 ? { yes: q.yes + sharesMicro, no: q.no } : { yes: q.yes, no: q.no + sharesMicro };
  const move = index === 0 ? sharesMicro : -sharesMicro;
  const moved = layers.map((layer) => ({ ...layer }));
  if (move !== 0n) {
    const direction: Direction = move > 0n ? 'up' : 'down';
    let left = move > 0n ? move : -move;
    for (const offer of offersOf(layers, direction)) {
      if (left === 0n) break;
      const take = smaller(left, offer.sizeMicro);
      moved[offer.layer] = { ...moved[offer.layer], d: moved[offer.layer].d + (direction === 'up' ? take : -take) };
      left -= take;
    }
    if (left > 0n) throw new BeyondBookError();
  }
  const costMicro = ratCeil(ratSub(poolExact(collateral, moved, after), poolExact(collateral, layers, q)));
  return { costMicro, layers: moved, q: after };
}

/** The most the position can move in a direction before the offers run out. */
export function capacityOf(layers: readonly Layer[], direction: Direction): bigint {
  return offersOf(layers, direction).reduce((sum, offer) => sum + offer.sizeMicro, 0n);
}

// ---------------------------------------------------------------------------
// building a layer
// ---------------------------------------------------------------------------

export interface LayerOptions {
  /** The last level boundary, in whole percent: the layer is cut there and, mirrored, at 100 − top (`99`). */
  topTicks?: number;
}

/** `F(x) = b·ln(1 + e^{x/b})`, written so that it is accurate for either sign of `x`. */
function curveAt(x: number, b: number): number {
  const scaled = x / b;
  return scaled >= 0 ? b * (scaled + Math.log(1 + Math.exp(-scaled))) : b * Math.log(1 + Math.exp(scaled));
}

/**
 * The levels of one side of a layer that starts at the price `startTicks` percent and goes up to `topTicks`, 1% a level:
 * `size_j = b·(logit p_j − logit p_{j−1})`, rounded at the level boundaries, and the cost the curve's cash between them,
 * rounded up (`lib/book.ts` `buildBook`, for any start).
 */
function sideLevels(b: number, startTicks: number, topTicks: number): Level[] {
  const levels: Level[] = [];
  const position = (ticks: number): number => {
    const p = ticks / 100;
    const at = Math.round(b * Math.log(p / (1 - p)));
    if (!Number.isSafeInteger(at)) throw new RangeError(`layers: b is too large, got ${b}`);
    return at;
  };
  const start = position(startTicks);
  let boundary = start;
  let cash = 0n;
  for (let ticks = startTicks + 1; ticks <= topTicks; ticks += 1) {
    const here = position(ticks);
    const size = BigInt(here) - BigInt(boundary);
    if (size < 1n) throw new RangeError(`layers: b = ${b} is too small: a level would hold no share`);
    const cashHere = costToMicro(curveAt(here, b) - curveAt(start, b));
    levels.push({ size, cost: cashHere - cash });
    boundary = here;
    cash = cashHere;
  }
  return levels;
}

/**
 * A layer of size `b` anchored at `anchorTicks` percent (1 to 99), with its position at 0: asks from the anchor up to
 * the top, bids from it down to 100 − top. Its worst loss, from the anchor, is `b·ln(top / min(p, 1 − p))`.
 */
export function buildLayer(id: number, b: number, anchorTicks: number, options: LayerOptions = {}): Layer {
  if (!(b > 0) || !Number.isFinite(b)) throw new RangeError(`layers: b must be finite and > 0, got ${b}`);
  if (!Number.isInteger(anchorTicks) || anchorTicks < 1 || anchorTicks > 99) {
    throw new RangeError(`layers: the anchor is a whole percent from 1 to 99, got ${anchorTicks}`);
  }
  const top = options.topTicks ?? 99;
  if (!Number.isInteger(top) || top < 50 || top > 99)
    throw new RangeError(`layers: the top is from 50 to 99, got ${top}`);
  return {
    id,
    anchorTicks,
    b,
    up: sideLevels(b, anchorTicks, top),
    down: sideLevels(b, 100 - anchorTicks, top),
    shelf: EMPTY_SHELF,
    d: 0n,
  };
}

/**
 * The size of a layer anchored at `anchorTicks` whose worst loss is the reserve `r` micro-units (7.1): the loss bound of
 * an LMSR that starts at `p`, `b' = r / ln(top / min(p, 1 − p))`, with the cut of the book at `top` counted in, so that
 * the layer posted has a reserve of `r` and not a little less. `0` when `r` is not positive.
 */
export function depthForReserve(r: bigint, anchorTicks: number, topTicks = 99): number {
  if (r <= 0n) return 0;
  const p = anchorTicks / 100;
  const m = Math.min(p, 1 - p);
  const top = topTicks / 100;
  if (!(top > m)) return 0;
  return Number(r) / Math.log(top / m);
}

/**
 * The layer a reserve `r` buys at `anchorTicks`: sized by {@link depthForReserve} and, as `bForCollateral` does, shrunk by
 * as little as it takes for its reserve to be at most `r` in integers. `null` when it cannot be built (a reserve too
 * small for a level to hold a micro-share, or an anchor with nothing to quote).
 */
export function layerForReserve(id: number, r: bigint, anchorTicks: number, options: LayerOptions = {}): Layer | null {
  let b = depthForReserve(r, anchorTicks, options.topTicks ?? 99);
  for (let attempt = 0; attempt < 12 && b > 0; attempt += 1) {
    let layer: Layer;
    try {
      layer = buildLayer(id, b, anchorTicks, options);
    } catch (err) {
      if (err instanceof RangeError) return null;
      throw err;
    }
    const reserve = layerReserve(layer);
    if (reserve <= r) return layer;
    b *= Math.min(1 - 1e-9, Number(r) / Number(reserve));
  }
  return null;
}

// ---------------------------------------------------------------------------
// consolidating
// ---------------------------------------------------------------------------

/**
 * What the layers hold, folded into at most two frozen layers (7.1, consolidation): the YES the layers with `d > 0` sold
 * and the cash they took for it, as layer 0 with one filled level (`size = Σ d_i`, `cost` that cash), and the NO the
 * layers with `d < 0` sold, likewise, as a layer `id` (left out when there is none). Every unfilled level, posted or
 * pulled, is dropped. Layer 0 keeps its id and its place, so its position is still what the share counts leave
 * (`Σ d = q_yes − q_no`). Both stay as they are: frozen layers offer nothing.
 *
 * Money: the pool `K + Σ cash + q_yes − Σ max(d, 0)` is kept to the micro-unit. The folded cash is the layers' exact
 * cash rounded up once: `K`, the share counts and `Σ max(d, 0)` are whole, so the new exact pool is the old one rounded
 * up, which is what {@link poolMicro} said before and what the maker's account holds at least (every order rounds up in
 * its favour). Rounded down, the pool would fall by a micro-unit whenever the cash had a fraction (#219, fuzz seed
 * 654290037). The worst loss of the two is at most the worst loss of the layers they replace: each side's reserve is at
 * most `ceil(Σ |d_i| − cash)` over the layers on that side, at most the reserve of their filled levels (whole numbers),
 * which those layers already counted.
 */
export function residualLayers(layers: readonly Layer[], id: number): Layer[] {
  let yes = 0n;
  let no = 0n;
  let cashYes = ratOf(0n);
  let cashAll = ratOf(0n);
  for (const layer of layers) {
    const cash = layerCash(layer);
    yes += shortYes(layer);
    no += shortNo(layer);
    cashAll = ratAdd(cashAll, cash);
    if (layer.d > 0n) cashYes = ratAdd(cashYes, cash);
  }
  // The cash of a layer is at most its |d| (every level costs at most its size), so, rounded up, both costs still fit
  // their sizes (whole numbers): `ceil(cash of the YES side) ≤ yes`, and the rest, `ceil(all) − ceil(YES side)`, is
  // between 0 and `ceil(cash of the NO side) ≤ no`.
  const total = ratCeil(cashAll);
  const costYes = ratCeil(cashYes);
  const costNo = total - costYes;
  const first = layers[0];
  const out: Layer[] = [
    {
      id: first.id,
      anchorTicks: first.anchorTicks,
      b: first.b,
      up: yes > 0n ? [{ size: yes, cost: costYes }] : [],
      down: [],
      shelf: EMPTY_SHELF,
      d: yes,
      frozen: true,
    },
  ];
  if (no > 0n) {
    out.push({
      id,
      anchorTicks: 50,
      b: first.b,
      up: [],
      down: [{ size: no, cost: costNo }],
      shelf: EMPTY_SHELF,
      d: -no,
      frozen: true,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// putting a level back
// ---------------------------------------------------------------------------

/** Whether the price `a` is lower than `b` (fractions of positive denominators). */
const cheaper = (a: Level, b: Level): boolean => a.cost * b.size < b.cost * a.size;

/**
 * `levels` with `level` put back in the unfilled part: after the levels the position has filled in part or whole (they
 * never move; the cash of the position is theirs), in order of price among the unfilled ones, before the first that is
 * dearer. A level that returns to a book whose position is past its old place lands after the filled ones, so the
 * filled prefix, the cash and the position are as they were. `offset` is the position measured along this side.
 */
export function putBack(levels: readonly Level[], offset: bigint, level: Level): Level[] {
  const filled = filledCount(levels, offset);
  let at = filled;
  while (at < levels.length && !cheaper(level, levels[at])) at += 1;
  return [...levels.slice(0, at), level, ...levels.slice(at)];
}
