/**
 * The reference price of a market (issue #219, `specs/market-maker.md` section 7 and step 9): the YES price the pages
 * show and the forecast fits, once a market has real resting orders besides its maker. Pure maths, client-safe, `number`
 * only: it is for display and for weights, never for money, which is the maker's and the engine's.
 *
 * ## Why
 *
 * Everything that reads "the market's YES price" (the cards, the sparklines, the day change, the expected date `𝔼`,
 * the chart) was written for a maker whose price is always defined and always a point of a smooth curve. A book with
 * real orders in it has a best bid and a best ask instead, and a thin one makes a noisy mid. So the pages read a rule
 * that is the maker's price when there is nothing else, and moves to what the real orders say as they build depth.
 *
 * ## The rule
 *
 * Inputs, all in YES terms: the maker's price (its curve, what the pages showed before), what the maker bids and asks
 * (`bid`, `ask`: null at the end of its book), its depth `b`, the price of the last trade, and the real resting depth
 * per level (`depthByLevel`, `server/reference.ts`).
 *
 * 1. **Best bid and ask.** The maker's and the real orders' together: the highest bid and the lowest ask. Real orders may
 *    sit inside the maker's quote (they win by price priority, spec 7), so they narrow it, never widen it.
 * 2. **The anchor.** The mid of that bid and ask when they are at most {@link REFERENCE_CUTOFF} apart (Polymarket's
 *    $0.10 [13]); else the last trade; else the maker's price, the last known.
 * 3. **The weight of the real orders** is their share of the depth: `R / (R + M)`, with `R` the real depth within
 *    {@link NEAR_BAND} of the price and `M` the maker's, both as the `b` that moves the price as far per share
 *    (`p(1−p)/b`, spec 7.1: depths add). No real depth: weight 0. As much real depth as the maker has: one half.
 * 4. **The price** is the maker's moved toward the anchor by that weight.
 *
 * What follows from it, and the tests hold (`tests/unit/reference-price.test.ts`):
 *
 * - **Without real depth the price is the maker's, exactly.** The LMSR never has any, and a book market has none until
 *   limit orders rest in it, so no page changes for them.
 * - **It never leaves the maker's quote.** It lies between the maker's bid and ask, or at the maker's own price when
 *   that is outside them (inside a level the book trades at the level's flat price and shows the curve's), and always
 *   between the maker's price and the anchor.
 * - **It moves continuously and one way as depth builds.** More real size at the same prices moves it further toward
 *   the anchor and never back; a new order cannot make it jump (the weight starts at 0).
 * - **It rises with the last trade** whenever the last trade is the anchor.
 * - **It is deterministic** and does not depend on the order of the levels.
 */

/** A spread wider than this (a probability) is not a price: the last trade is read instead (Polymarket's cutoff [13]). */
export const REFERENCE_CUTOFF = 0.1;

/** How far from the maker's price a real order still counts as depth near it: two ticks of the book's 1% levels. */
export const NEAR_BAND = 0.02;

/** One level of the real resting orders, in YES terms: its price and the size resting to buy and to sell there (micro-shares). */
export interface RealLevel {
  /** The level's YES price, a probability (a tick: 0.01 to 0.99). */
  price: number;
  /** Resting size that buys YES at this price. */
  bid: number;
  /** Resting size that sells YES at this price. */
  ask: number;
}

/**
 * The real levels of a book view as the limit orders give it (`depthByLevel`: asks and bids by whole percent, each with
 * the maker's shares, other accounts' resting shares and the viewer's own): the resting orders' share of it, others' and
 * the viewer's together, never the maker's, which the rule has from the maker. `level` is the YES price in whole percent.
 */
export function realLevelsOfBook(view: {
  asks: readonly { level: number; othersMicro: bigint; ownMicro: bigint }[];
  bids: readonly { level: number; othersMicro: bigint; ownMicro: bigint }[];
}): RealLevel[] {
  const at = new Map<number, RealLevel>();
  const level = (percent: number): RealLevel => {
    let row = at.get(percent);
    if (!row) at.set(percent, (row = { price: percent / 100, bid: 0, ask: 0 }));
    return row;
  };
  for (const a of view.asks) level(a.level).ask += Number(a.othersMicro + a.ownMicro);
  for (const b of view.bids) level(b.level).bid += Number(b.othersMicro + b.ownMicro);
  return [...at.values()].filter((l) => l.bid > 0 || l.ask > 0);
}

/** What the maker offers in its current state, in YES terms (`MarketMaker.standing`, `server/makers/types.ts`). */
export interface MakerQuote {
  /** The maker's price: the curve's, what a page shows without real orders. */
  price: number;
  /** The best price it buys YES at; `null`: it buys none (the end of its book, or no levels). */
  bid: number | null;
  /** The best price it sells YES at; `null`: it sells none. */
  ask: number | null;
  /** The depth it stands behind, as `b` in micro-shares (the market's `b`, or what is left of it after a fade). */
  depth: number;
}

export interface ReferenceInput {
  maker: MakerQuote;
  /** The YES price of the last trade; `null` for a market that never traded. */
  last?: number | null;
  /** The real resting depth, any order; absent or empty: none. */
  real?: readonly RealLevel[];
}

/** What the rule gives, and what it was made of: the columns a fill stores (`orders.reference_price` and the rest). */
export interface Reference {
  /** The reference price. */
  price: number;
  /** The best bid and ask, the maker's and the real orders' together; `null` where there is none. */
  bid: number | null;
  ask: number | null;
  /** The real depth near the price and the maker's, both as `b` in micro-shares. */
  realDepth: number;
  makerDepth: number;
  /** Where the price comes from: the maker (no real depth, or nothing better), the mid of the best bid and ask, or the last trade. */
  basis: 'maker' | 'mid' | 'last';
}

const clamp = (x: number, low: number, high: number): number => Math.min(high, Math.max(low, x));
const isProbability = (x: number): boolean => Number.isFinite(x) && x > 0 && x < 1;

/** The levels that make sense, by ascending price: a rule that sums floats must not depend on the order it is given them in. */
function sanitize(levels: readonly RealLevel[]): RealLevel[] {
  return levels
    .filter((l) => isProbability(l.price) && Number.isFinite(l.bid) && Number.isFinite(l.ask))
    .map((l) => ({ price: l.price, bid: Math.max(0, l.bid), ask: Math.max(0, l.ask) }))
    .sort((a, b) => a.price - b.price || a.bid - b.bid || a.ask - b.ask);
}

/**
 * The real depth near `price` as the `b` that gives the same price move per share (spec 7.1): the size resting within
 * {@link NEAR_BAND} of it, spread over the band's width, `size · p(1−p) / width`. The same unit as the maker's `b`, so
 * that they add and the share of each is a ratio. Zero for no size near it.
 */
export function realDepthNear(levels: readonly RealLevel[], price: number): number {
  if (!isProbability(price)) return 0;
  let size = 0;
  for (const level of sanitize(levels)) {
    if (Math.abs(level.price - price) <= NEAR_BAND + 1e-9) size += level.bid + level.ask;
  }
  return (size * price * (1 - price)) / (2 * NEAR_BAND);
}

/** The reference price of a market from its maker's quote, its last trade and its real resting depth. */
export function referencePrice(input: ReferenceInput): Reference {
  const { maker } = input;
  const p = clamp(Number.isFinite(maker.price) ? maker.price : 0.5, 0, 1);
  const makerDepth = Number.isFinite(maker.depth) && maker.depth > 0 ? maker.depth : 0;
  // The maker's quote around its own price: inside a level its bid and ask are the level's flat price, and its price
  // is the curve's, which can lie to either side of it, so the quote always includes the price.
  const low = Math.min(maker.bid ?? 0, p);
  const high = Math.max(maker.ask ?? 1, p);

  const real = sanitize(input.real ?? []);
  const bestRealBid = real.findLast((l) => l.bid > 0)?.price ?? null;
  const bestRealAsk = real.find((l) => l.ask > 0)?.price ?? null;
  const bids = [maker.bid, bestRealBid].filter((x): x is number => x !== null && Number.isFinite(x));
  const asks = [maker.ask, bestRealAsk].filter((x): x is number => x !== null && Number.isFinite(x));
  let bid = bids.length > 0 ? clamp(Math.max(...bids), low, high) : null;
  let ask = asks.length > 0 ? clamp(Math.min(...asks), low, high) : null;
  if (bid !== null && ask !== null && bid > ask) bid = ask = (bid + ask) / 2;

  const realDepth = realDepthNear(real, p);
  if (!(realDepth > 0)) return { price: p, bid, ask, realDepth: 0, makerDepth, basis: 'maker' };

  let anchor = p;
  let basis: Reference['basis'] = 'maker';
  if (bid !== null && ask !== null && ask - bid <= REFERENCE_CUTOFF) {
    anchor = (bid + ask) / 2;
    basis = 'mid';
  } else if (input.last !== undefined && input.last !== null && Number.isFinite(input.last)) {
    anchor = clamp(input.last, low, high);
    basis = 'last';
  }
  const weight = makerDepth > 0 ? realDepth / (realDepth + makerDepth) : 1;
  const moved = p + weight * (anchor - p);
  // The blend lies between its two ends; rounding must not put it a hair outside them.
  const price = clamp(moved, Math.min(p, anchor), Math.max(p, anchor));
  return { price, bid, ask, realDepth, makerDepth, basis };
}

/**
 * What a market's price weighs when a problem's markets are fitted together (`lib/forecast.ts`), from its depth: the
 * maker's and the real orders' add (spec 7.1), so real depth makes a market count more and a faded maker with nothing
 * in the book makes it count for next to nothing. At least 1 (one micro-share of depth), because the fit reads a weight
 * that is not positive as 1: an empty book must weigh less than the rest, not as much as them.
 */
export function depthWeight(makerDepth: number, realDepth: number): number {
  const sum =
    (Number.isFinite(makerDepth) ? Math.max(0, makerDepth) : 0) +
    (Number.isFinite(realDepth) ? Math.max(0, realDepth) : 0);
  return Math.max(1, sum);
}

/**
 * The reference of a market as the pages and the API carry it (`MarketJson.reference`), `null` for a market that has no
 * snapshot (it never traded, or traded before there were any): the pages then read the maker's price, as before.
 */
export interface ReferenceJson {
  /** The reference price, YES. */
  price: number;
  bid: number | null;
  ask: number | null;
  realDepth: number;
  makerDepth: number;
}

/** The YES price a page shows for a market: its reference price when it has one, else the maker's (`yesPrice`). */
export function shownYes(yesPrice: number, reference: Pick<ReferenceJson, 'price'> | null | undefined): number {
  return reference ? reference.price : yesPrice;
}
