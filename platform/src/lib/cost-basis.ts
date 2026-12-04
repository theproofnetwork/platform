/**
 * What a holding cost, by the average-cost method, replayed from its fills.
 *
 * A buy adds its cost to the basis. A sell removes the sold fraction of the
 * basis, so the shares still held keep their average price: selling part of
 * a position neither raises nor lowers what the rest is said to have cost.
 * A position sold to zero has no basis, and a later buy starts afresh.
 *
 * Integers throughout (AGENTS.md invariant 2); a sell's share of the basis rounds down, so the
 * shares kept carry the remainder. It is a display figure — how the viewer
 * entered, not a value and not a sale price — and nothing is paid on it.
 */
export interface Fill {
  /** Signed: negative is a sell. */
  sharesMicro: bigint;
  /** Signed: a buy's cost is positive, a sell's proceeds negative. */
  costMicro: bigint;
}

/** The part of `basisMicro` that selling `soldMicro` of `heldMicro` shares removes: all of it for the whole holding. */
export function soldBasis(basisMicro: bigint, heldMicro: bigint, soldMicro: bigint): bigint {
  if (heldMicro <= 0n) return 0n;
  return soldMicro >= heldMicro ? basisMicro : (basisMicro * soldMicro) / heldMicro;
}

export function costBasis(fills: readonly Fill[]): { sharesMicro: bigint; basisMicro: bigint } {
  let shares = 0n;
  let basis = 0n;
  for (const f of fills) {
    if (f.sharesMicro > 0n) {
      shares += f.sharesMicro;
      basis += f.costMicro;
    } else if (f.sharesMicro < 0n && shares > 0n) {
      const sold = -f.sharesMicro > shares ? shares : -f.sharesMicro;
      basis -= soldBasis(basis, shares, sold);
      shares -= sold;
    }
  }
  return { sharesMicro: shares, basisMicro: shares === 0n ? 0n : basis };
}

/** A fill as the account's own orders give it, with the pairs it closed (issue #218). */
export interface OrderFill extends Fill {
  outcomeId: string;
  marketId: string;
  /** The YES and NO pairs the order closed, in micro-shares of each outcome. */
  redeemedMicro: bigint;
}

/**
 * The account's fills in order, each followed by the pairs it closed (issue #218): redeeming `r` pairs takes `r` shares
 * out of both outcomes of the market, so it is replayed as a sale of `r` of each, with nothing received for the
 * share (the pair's credit is not a price for either). The shares kept carry their average price, as after a sale.
 * `outcomesOf` gives the outcome ids of a market.
 */
export function withRedeems(
  fills: readonly OrderFill[],
  outcomesOf: (marketId: string) => readonly string[],
): (Fill & { outcomeId: string })[] {
  return fills.flatMap((f) =>
    f.redeemedMicro > 0n
      ? [f, ...outcomesOf(f.marketId).map((outcomeId) => ({ outcomeId, sharesMicro: -f.redeemedMicro, costMicro: 0n }))]
      : [f],
  );
}
