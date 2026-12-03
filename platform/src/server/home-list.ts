import type { MarketListFilter } from '@/server/views';
import { defaultSearchMode } from '@/lib/search-ranking';
import { MARKET_SORTS, parseSearch, rankTerms, type MarketSort } from '@/lib/query';
import { normalizeSearch } from '@/lib/search';
import { rankedSearchBudget, searchBudget, searchIdentity } from '@/server/search-budget';

/**
 * The home page's main list (`app/markets-view.tsx`): what its query string asks for, and its filter for a viewer.
 * Shared with `/markets/more`, which reads the list's next pages as it scrolls on, so both read the same list.
 */

/** The status filter, default first. `closed`: past its due date, waiting for verdicts. */
export const STATUSES = ['open', 'closed', 'resolved', 'all'] as const;
export type Status = (typeof STATUSES)[number];

/** Markets per page in the main list. */
export const PAGE = 50;

export function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/** What the query string asks the list for: read without the database, so the page's frame can use it at once. */
export function homeQuery(sp: Record<string, string | string[] | undefined>) {
  const status: Status = (STATUSES as readonly string[]).includes(one(sp.status) ?? '')
    ? (one(sp.status) as Status)
    : 'open';
  // The search syntax (`lib/query.ts`). A `status:` in the query says where to
  // look, so the page's own status filter steps aside.
  const q = normalizeSearch(one(sp.q)) ?? undefined;
  const parsed = q ? parseSearch(q) : null;
  const statusFilter: Status = parsed?.fields.has('status') ? 'all' : status;
  // Without a `sort`, a search with words ranks by relevance, and anything else is newest first.
  // The menu offers the default as "" (no `sort`), so a new search goes back to best match.
  const words = rankTerms(parsed?.node ?? null).length > 0;
  // Browsing, the markets with something going on first (#171).
  const defaultSort: MarketSort = words ? 'relevance' : 'active';
  // Trending is a section of its own, not an order of the full list.
  const sorts = MARKET_SORTS.filter((s) => (s !== 'relevance' || words) && s !== defaultSort && s !== 'trending');
  const sort = sorts.find((s) => s === one(sp.sort));
  // The tag searched for alone, to mark it in the tag list.
  const tagFilter = parsed?.node?.kind === 'tag' && parsed.node.op === '=' ? parsed.node.value : undefined;
  return { status, q, parsed, statusFilter, words, defaultSort, sorts, sort, tagFilter };
}
export type HomeQuery = ReturnType<typeof homeQuery>;

/**
 * The filter of the main list ("All markets", or "Other matches" when searching) for this viewer: a signed-in viewer
 * who is not searching has their held and followed problems pinned above it, so it leaves those out. Also what
 * `/markets/more` reads its next pages with.
 */
export async function mainListFilter(h: HomeQuery, me: string | undefined, dashboard: boolean, reqHeaders: Headers) {
  const searchMode = defaultSearchMode();
  const rankedAllowed =
    !h.words ||
    searchMode === 'keyword' ||
    (h.sort !== undefined && h.sort !== 'relevance') ||
    (await rankedSearchBudget());
  const searcher = new Request('https://search.local', { headers: reqHeaders });
  const semanticAllowed =
    rankedAllowed && h.words && (searchMode === 'embedding' || searchMode === 'hybrid')
      ? await searchBudget(searcher, me)
      : false;
  const pins = dashboard && me !== undefined && !h.q;
  const filter: Omit<MarketListFilter, 'cursor' | 'limit'> = {
    status: h.statusFilter,
    q: h.q,
    search: rankedAllowed ? searchMode : 'keyword',
    semanticAllowed,
    searchIdentity: searchIdentity(searcher, me),
    exceptHeldBy: pins ? me : undefined,
    exceptFollowedBy: pins ? me : undefined,
    grouped: true,
    sort: h.sort ?? h.defaultSort,
  };
  return { filter, pins };
}
