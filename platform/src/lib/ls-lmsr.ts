/** Othman et al. (EC '10), §3.2. The maker type fixes alpha for the lifetime of a market. */
export const LS_LMSR_TYPE = 'ls-lmsr';
export const LS_LMSR_ALPHA = 0.05;

export type Inventory = readonly [yes: number, no: number];
export type OutcomeIndex = 0 | 1;

export function liquidity(q: Inventory, b: number): number {
  return b + LS_LMSR_ALPHA * (q[0] + q[1]);
}

export function inventoryAfter(q: Inventory, index: OutcomeIndex, delta: number): Inventory {
  return index === 0 ? [q[0] + delta, q[1]] : [q[0], q[1] + delta];
}

/**
 * The paper's cost at q + (s, s), less s, where s = b / (2 alpha). The virtual opening shares
 * give positive liquidity and carry no claims. The leading term is shifted for numerical stability.
 */
export function poolValue(q: Inventory, b: number): number {
  const depth = liquidity(q, b);
  return Math.max(...q) + depth * Math.log1p(Math.exp(-Math.abs(q[0] - q[1]) / depth));
}

export function tradeCost(q: Inventory, index: OutcomeIndex, delta: number, b: number): number {
  return poolValue(inventoryAfter(q, index, delta), b) - poolValue(q, b);
}

/** Softmax marks for the probability chart. The cost gradient adds alpha times entropy to each mark. */
export function marks(q: Inventory, b: number): Inventory {
  const odds = Math.exp(-Math.abs(q[0] - q[1]) / liquidity(q, b));
  const smaller = odds / (1 + odds);
  const larger = 1 - smaller;
  return q[0] >= q[1] ? [larger, smaller] : [smaller, larger];
}

/** The paper's marginal charges, the gradient of the cost function in §3.3.1. */
export function marginalPrices(q: Inventory, b: number): Inventory {
  const [yes, no] = marks(q, b);
  const entropy = -yes * Math.log(yes) - no * Math.log(no);
  const markup = LS_LMSR_ALPHA * entropy;
  return [yes + markup, no + markup];
}

/** Invert the monotone cost difference, in whole micro-shares, within the valid inventory. */
export function sharesForAmount(q: Inventory, index: OutcomeIndex, amount: number, b: number): number | null {
  if (!Number.isFinite(amount)) return null;
  const direction = amount < 0 ? -1 : 1;
  let lo = 0;
  let hi = direction < 0 ? q[index] : Number.MAX_SAFE_INTEGER;
  const size = Math.abs(amount);
  const magnitude = (n: number) => direction * tradeCost(q, index, direction * n, b);
  const limit = magnitude(hi);
  if (size >= limit) return size === limit ? direction * hi : null;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (magnitude(mid) <= size) lo = mid;
    else hi = mid;
  }
  return direction * lo;
}
