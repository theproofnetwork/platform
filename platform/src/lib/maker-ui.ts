import type { DepthInput } from '@/lib/book-depth';
import { BOOK_UI } from '@/lib/book-ui';
import { LMSR_UI } from '@/lib/lmsr-ui';
import { NO_DEPTH, UNPRICED, type DepthModel, type PriceCurve } from '@/lib/price-curve';
import { depthWeight, type ReferenceJson } from '@/lib/reference-price';

/**
 * What a page shows for a market, by the type of its market maker (issue #408). Pure and client-safe: the market page,
 * the trade box and the create page read a market's `maker` and ask `makerUi(type)` which blocks to show, so a new
 * type changes what they show by adding a descriptor here, not by an `if` in each page.
 *
 * The same goes for what a page computes: where a trade takes the price (the trading widget's staged trades), how much
 * a price counts in a problem's forecast, and what the collateral means for trading. Each is a field of the descriptor,
 * so no page imports a maker's maths. A test lists the files that may import the LMSR's.
 *
 * The server's maker (`server/makers/`) carries the same descriptor, and a test checks that each registered type has
 * one here, because a page that doesn't know a type shows no block of its own.
 */

/** One extra line of the trade box (see `MakerUi.tradeLines`): a label, an amount, and what hovering the label says. */
export interface TradeLine {
  label: string;
  /** The amount shown on the line, in micro-units. */
  valueMicro: string;
  tip: string;
}

export interface MakerUi {
  /** The type's name, for a person. */
  label: string;
  /** One line on how this maker prices, for the market's details. */
  how: string;
  /** What its size parameter `markets.b` is called in the market's details; `null` when it has none to show. */
  sizeLabel: string | null;
  /**
   * The lines the trade box shows besides the fee and the price, for a market of this type: for a maker with a
   * collateral, the market's, with what it is on hover. A maker without one (a book has no market-maker collateral)
   * returns none, and the box shows none.
   */
  tradeLines(market: { collateralMicro: string; b: number }): TradeLine[];
  /**
   * What the "?" next to the trade box's "Fee" says, in one line. Only true while the fee goes into a pot that refunds a
   * collateral: a maker for which it does not holds `null`, and the box shows the fee without a "?".
   */
  feeTip: string | null;
  /** The line of the trade box that says where the trade takes the price. */
  priceImpact: boolean;
  /** What the create page says about the collateral, under what opening costs. */
  collateralNote: string;
  /** What the create page says under the slider: how far one share moves the odds; `false`: nothing of the kind. */
  collateralDepth: boolean;
  /**
   * The shares a stake buys of outcome `index` on this board, rounded down, for the trade box, which asks for an amount
   * and sends a share count (the order is bounded by the quote the server gives for exactly that count). `0` when this
   * page cannot estimate it: the box then offers no trade.
   */
  sharesForStake(
    board: readonly { sharesMicro: string }[],
    index: number,
    stakeMicro: bigint,
    b: number,
    /** The resting orders on the book, by level (`GET /markets/{id}/book`), for a maker whose orders meet them first. */
    resting?: DepthInput,
    /** The stored text of the market's book (`Market.makerParams`), when the page has it: the book is built from it. */
    params?: string,
  ): bigint;
  /**
   * How the YES price of a market of this type with size `b` (`markets.b`) moves with trades, in closed form: what the
   * trading widget stages with (`lib/staging.ts`). `UNPRICED` when the page has none: nothing can be staged.
   */
  curve(b: number, params?: string): PriceCurve;
  /**
   * How much a price in a market of size `b` counts when a problem's markets are fitted together (`lib/forecast.ts`):
   * deeper, heavier. Only the ratios between one problem's markets count, so any unit will do; `1` for all is "equal".
   */
  weight(b: number): number;
  /** What the collateral means for trading: the create page's slider (see `collateralDepth`) and the hover on the trade box's collateral line. */
  depthModel: DepthModel;
}

/** What a page shows for a type it does not know (a newer server than the page): nothing of its own, and no trade. */
const UNKNOWN_UI: MakerUi = {
  label: 'Market maker',
  how: '',
  sizeLabel: null,
  tradeLines: () => [],
  feeTip: null,
  priceImpact: false,
  collateralNote:
    'The collateral is the market maker’s most it can lose. What it has left when the market resolves comes back to you.',
  collateralDepth: false,
  sharesForStake: () => 0n,
  curve: () => UNPRICED,
  weight: () => 1,
  depthModel: NO_DEPTH,
};

const TYPES = new Map<string, MakerUi>([
  ['lmsr', LMSR_UI],
  ['book', BOOK_UI],
]);

/** The descriptor of a maker type. A type nobody described shows no block of its own. */
export function makerUi(type: string): MakerUi {
  return TYPES.get(type) ?? { ...UNKNOWN_UI, label: type };
}

/**
 * The price curve of a market, by its maker type and size: what its trades are staged with. A book re-anchored into
 * more than one layer (#219, spec 7.1) shows the newest layer's price, which says nothing of the position the page
 * would price from: nothing is staged on it (`UNPRICED`), rather than a cost the server would not charge.
 */
export function curveOf(market: { maker: string; b: number; makerParams?: string; makerState?: { state: string } }): PriceCurve {
  if (market.makerState?.state === 'layered') return UNPRICED;
  return makerUi(market.maker).curve(market.b, market.makerParams);
}

/**
 * What a market's price counts for in its problem's forecast (issue #219): by its depth when it has a snapshot of it, the
 * maker's and the resting orders' added (`depthWeight`), else by its maker type and size. For a market with no resting
 * order the depth is the maker's `b` and the two are the same number; a market with some counts for more.
 */
export function weightOf(
  market: { maker: string; b: number },
  depth?: Pick<ReferenceJson, 'makerDepth' | 'realDepth'> | null,
): number {
  return depth ? depthWeight(depth.makerDepth, depth.realDepth) : makerUi(market.maker).weight(market.b);
}

/** Adds a type: where a new maker's descriptor is registered (and, in a test, a fake one). */
export function registerMakerUi(type: string, ui: MakerUi): void {
  TYPES.set(type, ui);
}

/** Removes a type again (a test's fake one). */
export function unregisterMakerUi(type: string): void {
  TYPES.delete(type);
}

/** The types with a descriptor. */
export function makerUiTypes(): string[] {
  return [...TYPES.keys()];
}
