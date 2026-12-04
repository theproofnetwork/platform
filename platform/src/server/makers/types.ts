import type { MakerLevel } from '@/lib/matching';
import type { MakerUi } from '@/lib/maker-ui';

/**
 * A market maker (issue #408): what prices a market's orders and holds its money. Every market has one, named by
 * `markets.maker`; the engine asks `getMaker(market.maker)` and never knows which it got. The LMSR is the first
 * (`lmsr.ts`); the book of #219 and an order book are meant to follow.
 *
 * What a maker is and is not responsible for:
 *
 * - **Prices and costs.** Given the market's state, what an order costs (rounded to micro-units, in the market's
 *   favour: a buy up, a sell down), the prices before and after, and the state after.
 * - **The pool.** What its account must hold for the state, and the most it can lose.
 * - **The end.** Nothing of its own: a market that ended holds nothing (MONEY.md), so what its creator gets back is
 *   always what the maker has left once the winners are paid (`creatorPayout`, `lib/fee.ts`). A maker that held a
 *   reserve back would have to release it to the pool first.
 *
 * What it is not: the share counts (`outcomes.shares_micro`), positions, the ledger, the fee and the redeem of a YES
 * and NO pair. Those are the same for every maker, in `engine.ts`; a maker's cost never includes a fee, and the fee
 * never moves its state or its price.
 *
 * What the rest of the platform relies on, which a maker must keep (the engine and `money-check.ts` do not ask the
 * maker, they assume it; `tests/helpers/maker-conformance.ts` is these as checks, run on every registered type):
 *
 * 1. **The pool is the value of the state.** An order costs `valueMicro(after) − valueMicro(before)`, rounded up once
 *    (a sell's proceeds down), so the cost of a path does not depend on the path, and an open market's pool is
 *    `valueMicro(state)` plus at most one micro-unit for each order and one for the collateral
 *    (`checkMoney`'s tolerance), never less.
 * 2. **A pair is worth one unit.** Closing a YES and NO pair takes a unit of each from the share counts and one unit
 *    from the pool (the engine's redeem, for every maker): `valueMicro(q − (u, u)) = valueMicro(q) − u`, to float
 *    error. A maker whose value does not move like that cannot sit behind the engine's redeem.
 * 3. **The pool covers the claim.** `poolMicro(state)` is at least the larger outcome's shares, so the winners can
 *    always be paid, and the creator loses at most its collateral.
 * 4. **Opening.** `open(K)` gives a size for which the opening pool and `maxLossMicro` are within `K`: the creator
 *    pays exactly `K`.
 * 5. **A refusal is an `EngineError` of code `invalid_size`.** A maker that cannot take an order (the book ends at its
 *    last level, 99%, and takes a piece of only so many levels for one order) says so by throwing it from `quote`,
 *    and nothing is written. The refusal names the largest order of that kind that works (`limit`, in the message and
 *    in `details.maxSharesMicro`). Every maker must take a small order from the opening state
 *    (`tests/helpers/maker-conformance.ts` checks it).
 *
 * A maker is also described for the pages (`ui`, `lib/maker-ui.ts`): which blocks they show, and the closed forms they
 * size trades with (`curve`, `weight`, `depthModel`). Those must say what `quote` does, to a micro-unit
 * (`checkDescriptorMatchesMaker`); the LMSR's maths is imported by its own files alone (`tests/unit/maker-imports.test.ts`).
 */

/**
 * What a maker prices from: the share counts of the outcomes (as floats, in micro-shares, indexed by `ordinal`) and the
 * size parameter `b` the market stored when it opened (`markets.b`, never changed: AGENTS.md invariant 4).
 */
export interface MakerState {
  q: number[];
  b: number;
  /**
   * What the maker froze when the market opened (`markets.maker_params`, set from `open`'s `params`), for a maker that
   * has something besides `b`: the book's levels. Opaque to everything but the maker; a state that has none is priced
   * from `b` alone.
   */
  params?: string | null;
}

export interface MakerQuote {
  /** Signed, in micro-units: a buy is positive, a sell's proceeds negative. For the whole size, slippage included. */
  costMicro: bigint;
  /** The traded outcome's price before and after the order. */
  priceBefore: number;
  priceAfter: number;
}

export interface MarketMaker {
  /** The value of `markets.maker`. */
  readonly type: string;
  /** What the pages show for it: the same descriptor `lib/maker-ui.ts` holds for the browser. */
  readonly ui: MakerUi;

  /**
   * The size parameter a market opens with for the collateral its creator puts in; stored as `markets.b` and never
   * changed. The creator pays exactly `collateralMicro`, and the maker's pool must cover the opening state with it.
   */
  open(collateralMicro: bigint): { b: number; params?: string };
  /**
   * The state of a market from its `b`, what it froze when it opened (`params`, `markets.maker_params`; absent when it
   * froze nothing) and its outcomes' share counts, in `ordinal` order.
   */
  stateOf(b: number, sharesMicro: readonly bigint[], params?: string | null): MakerState;

  /** Each outcome's price, a probability, in `ordinal` order. */
  prices(state: MakerState): number[];
  /** The YES price (outcome 0): what lists sort by and a card shows. */
  yesPrice(state: MakerState): number;
  /** What `sharesMicro` more shares (negative: fewer) of outcome `index` cost, and the prices around it. */
  quote(state: MakerState, index: number, sharesMicro: bigint): MakerQuote;
  /**
   * For a maker that ends or caps an order (the book: at 99% and 1%, and at so many levels for one order): the
   * largest order of one kind (outcome `index`, a buy or a sell) that `quote` still takes from this state, signed like
   * `sharesMicro`, and the price of the outcome after it. A larger order is refused with `invalid_size` and says this
   * size. Absent for a maker that takes any size (the LMSR).
   */
  limit?(state: MakerState, index: number, direction: 'buy' | 'sell'): { sharesMicro: bigint; priceAfter: number };
  /** The state after the order. */
  apply(state: MakerState, index: number, sharesMicro: bigint): MakerState;

  /**
   * The maker's standing offers from this state, for a maker that has them (the book, issue #219): what an order meets
   * in the direction it moves the position, best price first, in YES terms (`lib/matching.ts` `MakerLevel`): `up` for
   * a buy of YES or a sale of NO, `down` for a sale of YES or a buy of NO. A market takes limit orders only when its
   * maker has this: resting orders are merged into those levels by price, and what is left of an order for the maker is
   * priced by `quote`, in the order the steps happen. A maker without it (the LMSR, a curve with no levels) refuses them.
   */
  levels?(state: MakerState, direction: 'up' | 'down'): MakerLevel[];

  /** What the maker's pool is worth in this state, as a float in micro-units, before any rounding. */
  valueMicro(state: MakerState): number;
  /** What its account holds for this state, in micro-units: the value, rounded up. */
  poolMicro(state: MakerState): bigint;
  /** The most it can lose, in micro-units, for a market of this size: the creator's collateral covers it. */
  maxLossMicro(b: number): bigint;

  /**
   * What the maker stands ready to trade at in this state, in YES terms (issue #219, `lib/reference-price.ts`): its best
   * bid and ask (`null` where it has nothing on that side, as at the end of the book) and the depth it quotes with, as
   * `b`. Only a maker with discrete levels has any; the reference price of a market without it is the maker's price.
   */
  standing?(state: MakerState): { bid: number | null; ask: number | null; depth: number };
}
