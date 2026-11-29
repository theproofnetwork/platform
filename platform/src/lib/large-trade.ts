/**
 * When the trading widget warns before placing (issue #93): only for a trade that is large for the market
 * or for the viewer, as Manifold does (`docs/ai-notes/ux-case-study.md`, recommendation 7). Ordinary trades
 * place on the first press of Bet; a large one shows a warning first, and a second press places it.
 * Pure: prices are probabilities, amounts micro-units.
 */

/** A staged trade moving a market's YES price by more than this (30 points) is large. */
export const LARGE_MOVE = 0.3;

/** Staged trades spending, net of their sales, more than this share of the balance (half) are large. */
export const LARGE_BALANCE_SHARE = 0.5;

/** One market's YES price before and after its staged trade. */
export interface PriceMove {
  marketId: string;
  from: number;
  to: number;
}

/** Why staged trades are large: the moves over `LARGE_MOVE`, and the share of the balance when over half. */
export interface LargeTrade {
  moves: PriceMove[];
  /** What the trades spend net of their sales, as a share of the balance; `null` when not over the limit. */
  balanceShare: number | null;
}

/**
 * Whether staged trades are large, and why; `null` for ordinary ones. `spendMicro` is what they spend net
 * of what their sales take in (sales are placed first, so their money is there for the buys). A viewer
 * without a known balance, or with none, is judged on the price moves alone: the engine refuses what they
 * can't pay.
 */
export function largeTrade(moves: PriceMove[], spendMicro: number, balanceMicro: string | null): LargeTrade | null {
  const big = moves.filter((m) => Math.abs(m.to - m.from) > LARGE_MOVE);
  const balance = balanceMicro === null ? 0n : BigInt(balanceMicro);
  const spend = BigInt(Math.max(0, Math.round(spendMicro)));
  // spend > balance × ½, in integers.
  const over = balance > 0n && spend * 2n > balance;
  if (big.length === 0 && !over) return null;
  return { moves: big, balanceShare: over ? Number(spend) / Number(balance) : null };
}

/**
 * What a press of Bet does: places the staged trades, or, for large ones not yet warned about, shows the
 * warning. `warned` is whether the warning is showing for exactly these trades.
 */
export function betStep(large: LargeTrade | null, warned: boolean): 'place' | 'warn' {
  return large && !warned ? 'warn' : 'place';
}
