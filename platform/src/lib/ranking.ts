/** What the traders' ranking can be sorted by (issue #77), in the table's column order. */
export const RANKING_SORTS = ['profit', 'roi', 'winRate', 'markets', 'volume', 'trades', 'proofs'] as const;
export type RankingSort = (typeof RANKING_SORTS)[number];

export function isRankingSort(v: unknown): v is RankingSort {
  return typeof v === 'string' && (RANKING_SORTS as readonly string[]).includes(v);
}
