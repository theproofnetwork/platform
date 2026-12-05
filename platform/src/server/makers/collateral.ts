import { costToMicro, microToFloat } from '@/lib/money';

/**
 * `b` for a collateral: `C(0, b) = b·ln 2`, so `b = K / ln 2`. The opening cost is rounded once, in the house's
 * favour (up), and for about a tenth of the amounts that comes out one micro-unit over `K`; `b` then goes down by
 * a float step or two, so that the creator pays exactly the collateral they chose and the maker's balance still
 * covers `C(0)` (issue #386).
 */
export function liquidityForCollateral(collateralMicro: bigint): number {
  let b = microToFloat(collateralMicro) / Math.LN2;
  for (let step = 0; step < 8 && costToMicro(b * Math.LN2) > collateralMicro; step += 1) {
    b *= 1 - Number.EPSILON;
  }
  return b;
}
