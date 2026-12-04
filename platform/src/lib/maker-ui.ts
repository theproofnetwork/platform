import { sharesForCost } from '@/lib/lmsr';

/**
 * What a page shows for a market, by the type of its market maker (issue #408). Pure and client-safe: the market page,
 * the trade box and the create page read a market's `maker` and ask `makerUi(type)` which blocks to show, so a new
 * type changes what they show by adding a descriptor here, not by an `if` in each page.
 *
 * The server's maker (`server/makers/`) carries the same descriptor, and a test checks that each registered type has
 * one here, because a page that doesn't know a type shows no block of its own.
 */

export interface MakerUi {
  /** The type's name, for a person. */
  label: string;
  /** One line on how this maker prices, for the market's details. */
  how: string;
  /** What its size parameter `markets.b` is called in the market's details; `null` when it has none to show. */
  sizeLabel: string | null;
  /** The "Depth" block (#386): the collateral, how far one share moves the odds, and what a 10-unit buy does. */
  depth: boolean;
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
  sharesForStake(board: readonly { sharesMicro: string }[], index: number, stakeMicro: bigint, b: number): bigint;
}

/** The LMSR: one curve prices every order; its depth is the collateral (`b = collateral / ln 2`). */
export const LMSR_UI: MakerUi = {
  label: 'Automated market maker (LMSR)',
  how: 'One curve prices every trade: the more a trade moves the odds, the more it costs. Its depth follows from the creator’s collateral.',
  sizeLabel: 'liquidity b',
  depth: true,
  priceImpact: true,
  collateralNote:
    'The collateral is the market maker’s most it can lose. A larger one makes the market deeper: the odds move less per trade. When the market resolves, whatever the market maker has left after paying the winning shares comes back to you.',
  collateralDepth: true,
  sharesForStake: (board, index, stakeMicro, b) =>
    BigInt(
      Math.floor(
        sharesForCost(
          board.map((o) => Number(o.sharesMicro)),
          index,
          Number(stakeMicro),
          b,
        ),
      ),
    ),
};

/** What a page shows for a type it does not know (a newer server than the page): nothing of its own, and no trade. */
const UNKNOWN_UI: MakerUi = {
  label: 'Market maker',
  how: '',
  sizeLabel: null,
  depth: false,
  priceImpact: false,
  collateralNote:
    'The collateral is the market maker’s most it can lose. What it has left when the market resolves comes back to you.',
  collateralDepth: false,
  sharesForStake: () => 0n,
};

const TYPES = new Map<string, MakerUi>([['lmsr', LMSR_UI]]);

/** The descriptor of a maker type. A type nobody described shows no block of its own. */
export function makerUi(type: string): MakerUi {
  return TYPES.get(type) ?? { ...UNKNOWN_UI, label: type };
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
