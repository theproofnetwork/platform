/**
 * What a page may know, in closed form, of how a market maker moves the YES price of a binary market (issue #408).
 * Pure and client-safe, `number` only: for display and for sizing orders, never for money that is stored (the engine
 * prices every order itself, through the market's maker in `server/makers/`).
 *
 * The trade box, the staged trades of the trading widget (`lib/staging.ts`) and the create page's depth text all need
 * "where does the price go if I buy this much?" before there is an order to ask the server about. Each of them asks a
 * `PriceCurve` or a `DepthModel`, which the maker's descriptor (`lib/maker-ui.ts`) supplies; none of them knows which
 * maker it is asking. The LMSR's is `lib/lmsr-curve.ts`.
 *
 * Units: a curve is unit-free in what it is given, as long as the market's size, the costs and the shares are in the
 * same one (the pages use micro-units).
 */

/** A bet in one binary market: buy `shares` of `side` for `cost` (both in the units of the market's size). */
export interface Bet {
  side: 'yes' | 'no';
  shares: number;
  cost: number;
}

/** Prices this close to 0 or 1 are not reachable targets (the cost diverges, for any maker with a bounded loss). */
export const PRICE_EPS = 1e-4;

/** A target price kept at least `PRICE_EPS` from 0 and 1. */
export function clampPrice(q: number): number {
  return Math.min(1 - PRICE_EPS, Math.max(PRICE_EPS, q));
}

/**
 * How one binary market's YES price moves with trades, from the price it has now. Every method may answer `null`: this
 * market's maker cannot say (a sale larger than the market can pay back, or a maker the page has no closed form for).
 */
export interface PriceCurve {
  /** A signed trade and the curve at its resulting inventory, for makers whose depth changes with inventory. */
  tradeShares?(side: 'yes' | 'no', shares: number): { price: number; cost: number; curve: PriceCurve } | null;
  /** A signed stake converted directly to whole shares, where a price alone cannot encode the trade. */
  sharesForSpend?(side: 'yes' | 'no', amount: number): number | null;
  /** The bet that moves YES from `p` to `q`; `null` when they are the same price. */
  betToPrice(p: number, q: number): Bet | null;
  /**
   * The YES price after spending `cost` (≥ 0) on `side`, from YES price `p`. A negative `cost` is a sale's proceeds of
   * `side` shares, valid only while the result stays in (0, 1): `null` past it.
   */
  priceAfterSpend(p: number, side: 'yes' | 'no', cost: number): number | null;
  /** The YES price after `yesShares` YES shares are bought (> 0), or sold (< 0: the same as buying NO). */
  priceAfterShares(p: number, yesShares: number): number | null;
  /** The shares of `side` that move YES from `p` to `q` (negative: shares sold). */
  sharesBetween(p: number, q: number, side: 'yes' | 'no'): number | null;
}

/** The curve of a maker the page has no closed form for: nothing can be sized, so nothing can be staged. */
export const UNPRICED: PriceCurve = {
  betToPrice: () => null,
  priceAfterSpend: () => null,
  priceAfterShares: () => null,
  sharesBetween: () => null,
};

/**
 * What a market's collateral means for trading it (the create page's slider, #386, and the hover on the trade box's
 * collateral line), by its maker. The collateral is in micro-units, a spend in whole units.
 */
export interface DepthModel {
  /** What the hover on the trade box's collateral line says: what the collateral is, and how the market's size follows from it. */
  about(sizeMicro: number): string;
  /** How far one share moves the YES price from `p`, in points (1 point = 1 percentage point). */
  pointsPerShare(collateralMicro: bigint | string, p?: number): number;
  /** YES after a buy of `units` of YES from price `p`. */
  priceAfterBuy(collateralMicro: bigint | string, units: number, p?: number): number;
  /** The most the maker can lose for a winner that ends at `winnerAt`, as a share of the collateral (0 to 1). */
  lossShare(winnerAt: number): number;
}

/** The depth of a maker that has none to describe: what the pages show instead is nothing (their flags are off). */
export const NO_DEPTH: DepthModel = {
  about: () => '',
  pointsPerShare: () => 0,
  priceAfterBuy: (_collateralMicro, _units, p = 0.5) => p,
  lossShare: () => 0,
};
