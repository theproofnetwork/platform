import { EngineError } from '@/server/errors';
import { getMaker, type MakerState, type MarketMaker } from '@/server/makers';

/**
 * The model of the money fuzz (#219, `MONEY.md`): what the platform should hold after every step, written here and
 * not read from the engine. It knows the rules (the fee, the redeem of a pair, what a resolution and a void pay) and
 * asks only the market maker, a pure function, for a price. `events.ts` runs an operation on the real database and
 * `apply`s its result to a copy of this model: any difference between the two is a finding.
 */

export type Side = 'yes' | 'no';
export const otherSide = (side: Side): Side => (side === 'yes' ? 'no' : 'yes');

export const MICRO = 1_000_000n;
/** The slippage limit of an order that sets none: far above anything a trader here can pay. */
export const NO_LIMIT = 10n ** 15n;
/** The largest trade the engine prices (`priceTrade`): past 2^53 a float is a guess (issue #48). */
export const MAX_TRADE = BigInt(Number.MAX_SAFE_INTEGER);
/** Starting balances of the traders, in credits: from rich to one that cannot even open a market. */
export const GRANT_UNITS = [1000, 600, 300, 120, 15];
export const COLLATERAL_UNITS = 100;
export const COLLATERAL_MICRO = BigInt(COLLATERAL_UNITS) * MICRO;

export const abs = (x: bigint): bigint => (x < 0n ? -x : x);
export const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const max0 = (x: bigint): bigint => (x > 0n ? x : 0n);

export interface Held {
  yes: bigint;
  no: bigint;
}

/** One accepted order, as the model recorded it: what a void gives back is made of these. */
export interface ModelOrder {
  id: string;
  trader: string;
  side: Side;
  shares: bigint;
  cost: bigint;
  fee: bigint;
  redeemed: bigint;
}

export interface MMarket {
  name: string;
  id: string;
  yesId: string;
  noId: string;
  makerAccountId: string;
  /** The market maker's type (`markets.maker`). */
  maker: string;
  /** Its `b` and what it froze at opening (`markets.maker_params`): never change (AGENTS.md invariant 4). */
  b: number;
  params: string | null;
  creator: string;
  collateral: bigint;
  /** The creator's share of the fees, in basis points, as it was when the market opened. */
  shareBps: number;
  status: 'open' | 'resolved' | 'voided';
  paused: boolean;
  /** The outcomes' share counts (`outcomes.shares_micro`). */
  yes: bigint;
  no: bigint;
  /** The fee pot (`markets.fee_pot_micro`). */
  pot: bigint;
  held: Map<string, Held>;
  orders: ModelOrder[];
  /**
   * A market with resting orders (limit orders, #219): what an order or an end does there depends on a book the model
   * does not keep. Its operations are held to the rules and to the refusals that are known, and the model is read back
   * from the database after them (`stale`) instead of predicting them.
   */
  opaque: boolean;
}

/** What a key of an idempotent order stands for, by `<trader>|<key>`. */
export interface KeyedOrder {
  market: number;
  side: Side;
  shares: bigint;
  orderId: string;
}

export class Model {
  /** Every account by name: `t0..`, `a0..`, `treasury`, `maker:<market>`. */
  balance = new Map<string, bigint>();
  banned = new Set<string>();
  feeBps = 0;
  /** The creator's share of the fees the setting gives a market that opens now. */
  nextShareBps = 0;
  markets: MMarket[] = [];
  keys = new Map<string, KeyedOrder>();
  /** Set by an operation whose result the model cannot predict: the model is read back from the database (`World.resync`). */
  stale = false;
  /** What entered the platform: the grants. The balances always add up to it (invariant 11, `MONEY.md` rule). */
  initialTotal = 0n;

  clone(): Model {
    const copy = new Model();
    copy.balance = new Map(this.balance);
    copy.banned = new Set(this.banned);
    copy.feeBps = this.feeBps;
    copy.nextShareBps = this.nextShareBps;
    copy.keys = new Map(this.keys);
    copy.stale = this.stale;
    copy.initialTotal = this.initialTotal;
    copy.markets = this.markets.map((m) => ({
      ...m,
      held: new Map([...m.held].map(([name, held]) => [name, { ...held }])),
      orders: [...m.orders],
    }));
    return copy;
  }

  bal(name: string): bigint {
    return this.balance.get(name) ?? 0n;
  }

  add(name: string, delta: bigint): void {
    this.balance.set(name, this.bal(name) + delta);
  }

  heldBy(m: MMarket, trader: string): Held {
    return m.held.get(trader) ?? { yes: 0n, no: 0n };
  }
}

// ---------------------------------------------------------------------------
// the market maker, asked for a price
// ---------------------------------------------------------------------------

/**
 * The maker's state of a market. `stateOf` takes what the maker froze at opening as a third argument once a maker has
 * something besides `b` (the book, #219); a maker that has not reads two. Called through the wider signature so that
 * this file compiles and runs before and after that.
 */
export function stateOf(m: MMarket): MakerState {
  const maker = getMaker(m.maker);
  return (maker.stateOf as (b: number, shares: readonly bigint[], params?: string | null) => MakerState)(
    m.b,
    [m.yes, m.no],
    m.params,
  );
}

export const makerOf = (m: MMarket): MarketMaker => getMaker(m.maker);
export const indexOf = (side: Side): number => (side === 'yes' ? 0 : 1);

/** The most an order of one kind that the maker still takes, for a maker that ends (the book): `null` for one that does not. */
export function takes(m: MMarket, side: Side, direction: 'buy' | 'sell'): bigint | null {
  // `limit` is on `MarketMaker` once a maker can end (the book, #219); before that the interface has no such member.
  const maker = makerOf(m) as unknown as {
    limit?: (state: MakerState, index: number, direction: 'buy' | 'sell') => { sharesMicro: bigint };
  };
  return maker.limit ? maker.limit(stateOf(m), indexOf(side), direction).sharesMicro : null;
}

export type Priced = { refused: 'invalid_size' } | { cost: bigint; before: number; after: number };

/** What the engine's `priceTrade` does: the maker's price, and `invalid_size` for what it cannot or will not price. */
export function priceOf(m: MMarket, side: Side, shares: bigint): Priced {
  if (shares === 0n || shares > MAX_TRADE || shares < -MAX_TRADE) return { refused: 'invalid_size' };
  try {
    const q = makerOf(m).quote(stateOf(m), indexOf(side), shares);
    // A trade that would pay nothing is dust (`MONEY.md`, "Units and rounding").
    if (q.costMicro === 0n) return { refused: 'invalid_size' };
    return { cost: q.costMicro, before: q.priceBefore, after: q.priceAfter };
  } catch (err) {
    if (err instanceof EngineError && err.code === 'invalid_size') return { refused: 'invalid_size' };
    throw err;
  }
}

/** The side's own price now, as the maker shows it. */
export function priceNow(m: MMarket, side: Side): number {
  return makerOf(m).prices(stateOf(m))[indexOf(side)];
}

// ---------------------------------------------------------------------------
// the rules, written again (MONEY.md)
// ---------------------------------------------------------------------------

/**
 * The fee of a trade (`MONEY.md`, "The fee"): the basis points of the smaller of the cash and what the cash falls short
 * of paying (a micro-share pays one micro-unit), rounded up, never more than the cash.
 */
export function modelFee(shares: bigint, cost: bigint, bps: number): bigint {
  const cash = abs(cost);
  const room = abs(shares) - cash;
  const base = cash < room ? cash : room;
  if (bps === 0 || base <= 0n) return 0n;
  return min((BigInt(bps) * base + 9_999n) / 10_000n, cash);
}

/** What a resolved market's pot pays (`MONEY.md`, "The fee"): the creator's loss repaid, its share, and the treasury the rest. */
export function potSplit(collateral: bigint, remainder: bigint, pot: bigint, shareBps: number) {
  const used = min(pot, max0(collateral - remainder));
  const share = ((pot - used) * BigInt(shareBps)) / 10_000n;
  return { creator: remainder + used + share, treasury: pot - used - share };
}

/** The pairs an account holds once `shares` of `side` are added: the redeem takes them out at 1 each (MONEY.md rule 8). */
export function pairsAfter(held: Held, side: Side, shares: bigint): bigint {
  const after = { ...held, [side]: held[side] + shares };
  const least = after.yes < after.no ? after.yes : after.no;
  return least > 0n ? least : 0n;
}

/** The model's expectation of an order, in the order the engine checks (`runTrade`), or why it is refused. */
export type Verdict = { refused: string } | { cost: bigint; fee: bigint; pairs: bigint; before: number; after: number };

export function decideTrade(
  model: Model,
  plan: { trader: string; market: number; side: Side; shares: bigint; maxCost: bigint },
): Verdict {
  const m = model.markets[plan.market];
  if (m.status !== 'open') return { refused: 'market_not_open' };
  if (m.paused) return { refused: 'market_paused' };
  if (model.banned.has(plan.trader)) return { refused: 'account_banned' };
  const priced = priceOf(m, plan.side, plan.shares);
  if ('refused' in priced) return { refused: priced.refused };
  const fee = modelFee(plan.shares, priced.cost, model.feeBps);
  if (priced.cost > plan.maxCost) return { refused: 'slippage_exceeded' };
  const held = model.heldBy(m, plan.trader);
  if (plan.shares < 0n && held[plan.side] + plan.shares < 0n) return { refused: 'insufficient_shares' };
  const pairs = pairsAfter(held, plan.side, plan.shares);
  if (model.bal(plan.trader) + pairs < priced.cost + fee) return { refused: 'insufficient_balance' };
  return { cost: priced.cost, fee, pairs, before: priced.before, after: priced.after };
}

// ---------------------------------------------------------------------------
// sizes: where the edges are
// ---------------------------------------------------------------------------

/**
 * How big an order is, said so that the edges are found: below what a micro-unit of cost rounds away, at the price a
 * market ends at (99% and 1% for the book), exactly the whole of a position or the whole of what the maker takes, and
 * one micro-share either side of each. Resolved against the model when the order runs, not when it is drawn.
 */
export type Size =
  /** A handful of micro-shares: a cost that rounds to nothing, or to one micro-unit. */
  | { k: 'micro'; n: number }
  /** A plain size, in micro-shares. */
  | { k: 'units'; n: number }
  /** A share of what the trader's balance pays for (cost and fee), whatever the maker prices. */
  | { k: 'afford'; pct: number; delta: number }
  /** Up to the price `target` (in percent) of the side's own outcome, and `delta` micro-shares either side of it. */
  | { k: 'price'; target: number; delta: number }
  /** The whole of what the maker still takes (a book ends at 99% and 1%), and `delta` micro-shares either side of it. */
  | { k: 'limit'; delta: number }
  /** A sell of a share of the position held, the whole of it (`pct` 100) or one micro-share more. */
  | { k: 'held'; pct: number; delta: number };

/** The smallest buy of `side` that takes its own price to `target`, by bisection on the maker's own price. */
function sharesToPrice(m: MMarket, side: Side, target: number): bigint {
  const maker = makerOf(m);
  const state = stateOf(m);
  const index = indexOf(side);
  const priceAfter = (shares: bigint) => maker.prices(maker.apply(state, index, shares))[index];
  if (priceNow(m, side) >= target) return 1n;
  let lo = 1n;
  let hi = 100_000_000_000n;
  if (priceAfter(hi) < target) return hi;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (priceAfter(mid) < target) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** The most shares of `side` that `budget` pays for with its fee, by bisection on the model's own decision. */
function affordableShares(model: Model, m: MMarket, trader: string, side: Side): bigint {
  const index = model.markets.indexOf(m);
  let lo = 0n;
  let hi = 5_000n * MICRO;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    const verdict = decideTrade(model, { trader, market: index, side, shares: mid, maxCost: NO_LIMIT });
    if ('cost' in verdict || verdict.refused === 'account_banned') lo = mid;
    else hi = mid;
  }
  return lo;
}

/** The size of an order, signed (a sell is negative), against the model as it is now. `held` is the trader's side. */
export function sharesFor(model: Model, m: MMarket, trader: string, side: Side, size: Size): bigint {
  switch (size.k) {
    case 'micro':
      return BigInt(size.n);
    case 'units':
      return BigInt(size.n);
    case 'afford': {
      const most = affordableShares(model, m, trader, side);
      const part = (most * BigInt(size.pct)) / 100n + BigInt(size.delta);
      return part > 0n ? part : 1n;
    }
    case 'price': {
      const part = sharesToPrice(m, side, size.target / 100) + BigInt(size.delta);
      return part > 0n ? part : 1n;
    }
    case 'limit': {
      const room = takes(m, side, 'buy') ?? sharesToPrice(m, side, 0.99);
      const part = room + BigInt(size.delta);
      return part > 0n ? part : 1n;
    }
    case 'held': {
      const held = model.heldBy(m, trader)[side];
      const part = (held * BigInt(size.pct)) / 100n + BigInt(size.delta);
      return -(part > 0n ? part : 1n);
    }
  }
}

export const sizeText = (size: Size): string => {
  switch (size.k) {
    case 'micro':
    case 'units':
      return `${size.k}(${size.n})`;
    case 'afford':
      return `afford(${size.pct}%${size.delta ? `, ${size.delta > 0 ? '+' : ''}${size.delta}` : ''})`;
    case 'price':
      return `price(${size.target}%${size.delta ? `, ${size.delta > 0 ? '+' : ''}${size.delta}` : ''})`;
    case 'limit':
      return `limit(${size.delta > 0 ? '+' : ''}${size.delta})`;
    case 'held':
      return `held(${size.pct}%${size.delta ? `, ${size.delta > 0 ? '+' : ''}${size.delta}` : ''})`;
  }
};
