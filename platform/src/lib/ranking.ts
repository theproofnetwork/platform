/**
 * What the traders' ranking can be sorted by (issue #77), in the table's column order. No count of
 * trades or markets (the user, on #78): an exact count that grows by one when a market resolves shows
 * who traded in it, though trades are anonymous.
 */
export const RANKING_SORTS = ['netWorth', 'profit', 'roi', 'winRate', 'volume', 'proofs'] as const;
export type RankingSort = (typeof RANKING_SORTS)[number];

/**
 * An institution is public only once more than this many confirmed accounts are from it (#343): with fewer, it says
 * too much about who they are. Until then its accounts show only their name and handle, and it has no board.
 */
export const INSTITUTION_SHOWN_ABOVE = 5;

/** What a hidden institution's placeholder says on hover (#343). */
export const INSTITUTION_HIDDEN_TEXT = `Hidden until more than ${INSTITUTION_SHOWN_ABOVE} people from this institution have signed up.`;

export function isRankingSort(v: unknown): v is RankingSort {
  return typeof v === 'string' && (RANKING_SORTS as readonly string[]).includes(v);
}
