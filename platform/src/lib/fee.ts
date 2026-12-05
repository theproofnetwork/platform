/**
 * The trade fee and what a market's creator is paid at the end (issue #408, `MONEY.md`). Pure and client-safe: the
 * engine charges with it and the trade box says it before the order, so the two cannot disagree.
 *
 * The fee is a setting (`trade_fee_bps`, `server/settings.ts`), in basis points of a trade's cash, 50 (0.5%) until an
 * admin changes it (owner, Dec 5, #219). It goes into the market's fee pot (`markets.fee_pot_micro`, held in the market maker's account) and from there to
 * the creator at the end, up to what the creator put in, to the creator's share of the rest, and to the treasury.
 */

/**
 * What the "?" next to "Fee" in the trade box says, in one line, for a market that has a collateral: where a fee goes and
 * what it does for the collateral. A maker's descriptor (`MakerUi.feeTip`) says it, or says nothing.
 */
export const FEE_POT_TIP = 'Fees go into the market’s pot, which refunds the market’s collateral over time.';

/** The fee in basis points (1 bp = 0.01%): 0.5% until an admin changes it, at most 5%. */
export const TRADE_FEE_BPS = { default: 50, min: 0, max: 500 } as const;

/**
 * The most of the fees left after the creator's loss is repaid that the creator may be given, in basis points: 50%
 * (a constant in this one place, raised in code and not by a setting). The share itself, `creator_fee_share_bps`, is
 * set by an admin, 0 until then, and stored on each market when it opens.
 */
export const MAX_CREATOR_FEE_SHARE_BPS = 5000;
export const CREATOR_FEE_SHARE_BPS = { default: 0, min: 0, max: MAX_CREATOR_FEE_SHARE_BPS } as const;

const BPS = 10_000n;

/**
 * The fee of a trade, in micro-units, rounded up: `f · min(a, 1 − a) · shares`, with `a` the average price of the
 * traded outcome (`cost / shares`) and `f = bps / 10000`. In integers: `min(cost, shares − cost)` is
 * `min(a, 1 − a) · shares`, both in micro-units (one micro-share pays one micro-unit).
 *
 * It is charged on the cash leg: on top of the cost of a buy, out of the proceeds of a sell. The form is the same for
 * both outcomes, so closing a position by selling it and by buying the other side (a redeem, #218, which has no fee
 * of its own) costs the same to within the micro-unit that the two costs are rounded by. It is never more than the
 * cash of the trade, so a sell's proceeds always cover it.
 */
export function tradeFeeMicro(sharesMicro: bigint, costMicro: bigint, feeBps: number): bigint {
  if (!Number.isInteger(feeBps) || feeBps < 0) {
    throw new RangeError(`the fee is a whole number of basis points: ${feeBps}`);
  }
  if (feeBps === 0) return 0n;
  const shares = sharesMicro < 0n ? -sharesMicro : sharesMicro;
  const cash = costMicro < 0n ? -costMicro : costMicro;
  const other = shares - cash;
  const base = cash < other ? cash : other;
  if (base <= 0n) return 0n;
  const fee = (BigInt(feeBps) * base + BPS - 1n) / BPS;
  return fee < cash ? fee : cash;
}

export interface CreatorPayout {
  /** What the creator receives from the market's side: the maker's remainder, the fees that repay its loss, its share. */
  creatorMicro: bigint;
  /** The part of the fee pot that repays the creator's loss (inside `creatorMicro`, never inside `shareMicro`). */
  repaidMicro: bigint;
  /** The creator's share of what is left of the pot after that (inside `creatorMicro`). */
  shareMicro: bigint;
  /** The rest of the pot: it goes to the treasury. */
  treasuryMicro: bigint;
}

/**
 * What a resolved market pays its creator (issue #408): what the maker has left, `remainder`, and out of the fee pot
 * `pot` first what repays its loss, up to the collateral `K`, then a share of what is left.
 *
 *   used     = min(pot, max(0, K − remainder))        the loss the fees repay
 *   share    = ⌊(pot − used) · shareBps / 10000⌋      the creator's cut of the rest, rounded down
 *   creator  = remainder + used + share
 *   treasury = pot − used − share
 *
 * With no share this is `max(remainder, min(K, remainder + pot))`: the fees only repay, they never lift the creator
 * above the collateral, so it cannot earn from the fees of its own trades. A maker that ended above the collateral
 * (traders lost to it) pays its creator all of that, as it did before fees existed; then `used` is 0. With a share,
 * the creator earns that part of the fees on top, and a creator trading against itself pays 100% of each fee and
 * gets back at most `shareBps / 10000` of it.
 *
 * This is the only place the rule is written. A void does not use it: it refunds every account its cost and fee, the
 * creator its own and the maker's remainder, and no fee is kept.
 */
export function creatorPayout(
  collateralMicro: bigint,
  remainderMicro: bigint,
  potMicro: bigint,
  shareBps = 0,
): CreatorPayout {
  if (remainderMicro < 0n || potMicro < 0n || collateralMicro < 0n) {
    throw new RangeError('creatorPayout: the collateral, the remainder and the pot are not negative');
  }
  if (!Number.isInteger(shareBps) || shareBps < 0 || shareBps > MAX_CREATOR_FEE_SHARE_BPS) {
    throw new RangeError(
      `creatorPayout: the share is from 0 to ${MAX_CREATOR_FEE_SHARE_BPS} basis points: ${shareBps}`,
    );
  }
  const room = collateralMicro > remainderMicro ? collateralMicro - remainderMicro : 0n;
  const repaidMicro = potMicro < room ? potMicro : room;
  const shareMicro = ((potMicro - repaidMicro) * BigInt(shareBps)) / BPS;
  return {
    creatorMicro: remainderMicro + repaidMicro + shareMicro,
    repaidMicro,
    shareMicro,
    treasuryMicro: potMicro - repaidMicro - shareMicro,
  };
}

/** "1%" for 100 basis points, "0.25%" for 25; no trailing zeros. */
export function feeText(feeBps: number): string {
  const text = (feeBps / 100).toFixed(2).replace(/\.?0+$/, '');
  return `${text || '0'}%`;
}
