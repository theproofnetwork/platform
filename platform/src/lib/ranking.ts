/**
 * What the traders' ranking can be sorted by (issue #77), in the table's column order. No count of
 * trades or markets (the user, on #78): an exact count that grows by one when a market resolves shows
 * who traded in it, though trades are anonymous.
 */
export const RANKING_SORTS = ['netWorth', 'realised', 'winRate', 'volume', 'opened', 'proofs'] as const;
export type RankingSort = (typeof RANKING_SORTS)[number];

/**
 * The institution the team's own accounts are invited with (#299): they run the site, so they aren't listed on the
 * ranking or on any board, though they may trade, and each still sees its own row.
 */
export const TEAM_INSTITUTION = 'qedmarket';

// Whether an institution is shown is a setting and the person's own switch (#370): `lib/settings.ts`, `server/settings.ts`.

export function isRankingSort(v: unknown): v is RankingSort {
  return typeof v === 'string' && (RANKING_SORTS as readonly string[]).includes(v);
}
