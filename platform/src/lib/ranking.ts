/**
 * What the traders' ranking can be sorted by (issue #77), in the table's column order. No count of
 * trades or markets (the user, on #78): an exact count that grows by one when a market resolves shows
 * who traded in it, though trades are anonymous.
 */
export const RANKING_SORTS = ['netWorth', 'profit', 'roi', 'winRate', 'volume', 'proofs'] as const;
export type RankingSort = (typeof RANKING_SORTS)[number];

export function isRankingSort(v: unknown): v is RankingSort {
  return typeof v === 'string' && (RANKING_SORTS as readonly string[]).includes(v);
}
