/**
 * One colour per market of a problem, the soonest due first, the same in the
 * price chart, the "Solved by …?" list, the prediction plot and the trading
 * widget (issue #77), so a market is recognised across them.
 */
export const MARKET_COLORS = ['#1f4e8c', '#2a9d8f', '#8e5bc5', '#d08a2b', '#b31b1b', '#5b8a3a', '#6b6b6b', '#c2477a'];

export function marketColor(i: number): string {
  return MARKET_COLORS[i % MARKET_COLORS.length];
}
