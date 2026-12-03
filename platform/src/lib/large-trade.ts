/**
 * When placing a trade takes one more press (issue #93). Ordinary trades place on the first press, as before;
 * a trade that is large for its market or for the trader first shows a warning, and the next press places it.
 * The studied sites warn on price impact instead of confirming every trade (Manifold: "over half your balance",
 * "moves the market more than about 30 points"), and a confirm on every trade would only teach people to click
 * through it. The thresholds are the two constants below; ARCHITECTURE.md records the decision.
 *
 * Pure: prices are probabilities (0.3 is 30 points), amounts micro-units. It needs only what the trade box
 * already has: the quote's price before and after and its cost (or the widget's own staged prices and totals),
 * and the viewer's balance.
 */

/** A trade moving a market's price by at least this much is large: 30 percentage points. */
export const LARGE_PRICE_MOVE = 0.3;

/** A trade spending more than this share of the balance, net of what its sales take in, is large: half. */
export const LARGE_BALANCE_SHARE = 0.5;

// Prices are floats: 0.8 − 0.5 is 0.30000000000000004 and 0.55 − 0.25 one ulp under 0.3. A move of 30 points
// counts as 30 points either way.
const EPSILON = 1e-9;

/** One market's price of an outcome before and after a trade. */
export interface PriceMove {
  marketId: string;
  outcome: 'yes' | 'no';
  from: number;
  to: number;
}

/** Why a trade is large: its moves of at least `LARGE_PRICE_MOVE`, and the share of the balance when over the limit. */
export interface LargeTrade {
  moves: PriceMove[];
  /** What the trade spends net of its sales, as a share of the balance; `null` when not over `LARGE_BALANCE_SHARE`. */
  balanceShare: number | null;
}

/** A move in whole percentage points, as the warning says it: 0.2 → 0.55 is 35. */
export function movePoints(m: PriceMove): number {
  return Math.round(Math.abs(m.to - m.from) * 100);
}

/**
 * Whether a trade is large, and why; `null` for an ordinary one. `moves` are the prices it moves, one per
 * market; `spendMicro` is what it spends net of what its sales take in (negative when it takes in more). A
 * viewer whose balance is unknown or not positive is judged on the price moves alone: the engine refuses
 * what they can't pay.
 */
export function largeTrade(
  moves: PriceMove[],
  spendMicro: bigint,
  balanceMicro: bigint | string | null,
): LargeTrade | null {
  const big = moves.filter((m) => Math.abs(m.to - m.from) >= LARGE_PRICE_MOVE - EPSILON);
  const balance = balanceMicro === null ? 0n : BigInt(balanceMicro);
  // spend > balance × share, in integers: the share in millionths.
  const over = balance > 0n && spendMicro * 1_000_000n > balance * BigInt(Math.round(LARGE_BALANCE_SHARE * 1_000_000));
  if (big.length === 0 && !over) return null;
  return { moves: big, balanceShare: over ? Number(spendMicro) / Number(balance) : null };
}

/**
 * What a press of the trade button does: place the trade, or, for a large one not yet warned about, show the
 * warning. `warned` is whether the warning is showing for exactly this trade.
 */
export function tradeStep(large: LargeTrade | null, warned: boolean): 'place' | 'warn' {
  return large && !warned ? 'warn' : 'place';
}
