/**
 * Redeeming a YES and a NO pair (issue #218, `MONEY.md`).
 *
 * A YES share and a NO share of one market together pay exactly 1 whatever happens. So when an order leaves an
 * account holding both, the engine redeems `min(YES, NO)` pairs at once, in the order's transaction, for exactly 1
 * credit a pair: no fee, no effect on the price. This module is the rule alone, with no storage, so that the engine
 * and the trade box (which says it before the order) cannot disagree.
 *
 * Units: shares are whole micro-shares and one share pays 1 credit, so a micro-pair pays exactly 1 micro-unit and
 * nothing is rounded.
 */

export type Side = 'yes' | 'no';

/** What an account holds of one market, in micro-shares. */
export interface Held {
  yes: bigint;
  no: bigint;
}

/** Micro-units one micro-share pair pays when redeemed. */
export const PAIR_PAYS_MICRO = 1n;

export function otherSide(side: Side): Side {
  return side === 'yes' ? 'no' : 'yes';
}

/** The pairs `held` contains, after any trade. */
export function pairsIn(held: Held): bigint {
  const least = held.yes < held.no ? held.yes : held.no;
  return least > 0n ? least : 0n;
}

/** What the account holds once a trade of `sharesMicro` (negative sells) of `side` has been filled, before the redeem. */
export function heldAfter(held: Held, side: Side, sharesMicro: bigint): Held {
  return { ...held, [side]: held[side] + sharesMicro };
}

/**
 * The pairs an order of `sharesMicro` (negative sells) of `side` redeems, in micro-shares of each outcome: all the
 * pairs the account holds once it is filled. After every order none is left, so a buy of the side not held closes
 * as many as it buys, up to the other side's holding. (A sell closes one only for an account that held a pair
 * from before this rule.)
 */
export function redeemedBy(held: Held, side: Side, sharesMicro: bigint): bigint {
  return pairsIn(heldAfter(held, side, sharesMicro));
}

/** What redeeming `pairsMicro` pays, in micro-units. */
export function redeemPays(pairsMicro: bigint): bigint {
  return pairsMicro * PAIR_PAYS_MICRO;
}
