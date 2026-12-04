import type { MarketListFilter } from '@/server/views';
import { inOrder, many, matchOf } from '@/lib/filters';
import { defaultSearchMode } from '@/lib/search-ranking';
import { MARKET_SORTS, parseSearch, rankTerms, type MarketSort } from '@/lib/query';
import { normalizeSearch } from '@/lib/search';
import { normalizeTag, tagQuery } from '@/lib/tags';
import { rankedSearchBudget, searchBudget } from '@/server/search-budget';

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

const isStatus = (s: string): s is Status => (STATUSES as readonly string[]).includes(s);

/** Whether the search words have an `OR` of their own, which a filter added after them must not become part of. */
const hasOr = (words: string) => /(^|[\s)])or($|[\s(])/i.test(words);

/**
 * What the query string asks the list for: read without the database, so the page's frame can use it at once.
 *
 * The filter bar's filters take several values (#336). `?status=open&status=resolved` is the markets in any of them;
 * `?tag=a&tag=b` the problems with every one of the tags, or with any of them under `?match=any`. They are added to the
 * search as terms, `tag:a tag:b`, `(tag:a OR tag:b)` and `(status:open OR status:resolved)`, so the list is read the
 * one way it already is. `typed` is what the search box holds, without them. A tag that can't be one is left out.
 */
export function homeQuery(sp: Record<string, string | string[] | undefined>) {
  // `all` goes with no other status. None given is the page's own, open.
  const given = many(sp.status).filter(isStatus);
  const statuses: Status[] = given.includes('all') ? ['all'] : inOrder(given, STATUSES);
  // One status filters the list as it always did; several are in the search, so the list itself has none.
  const status: Status = statuses.length === 0 ? 'open' : statuses.length === 1 ? statuses[0] : 'all';
  const typed = normalizeSearch(one(sp.q)) ?? undefined;
  const tags = [...new Set(many(sp.tag).flatMap((t) => normalizeTag(t) ?? []))];
  const match = matchOf(sp.match);
  const filters = [
    tags.length < 2 || match === 'and' ? tags.map(tagQuery).join(' ') : `(${tags.map(tagQuery).join(' OR ')})`,
    statuses.length < 2 ? '' : `(${statuses.map((s) => `status:${s}`).join(' OR ')})`,
  ].filter(Boolean);
  // The search syntax (`lib/query.ts`). A `status:` in the query says where to
  // look, so the page's own status filter steps aside.
  const q =
    normalizeSearch(
      [typed && filters.length > 0 && hasOr(typed) ? `(${typed})` : typed, ...filters].filter(Boolean).join(' '),
    ) ?? undefined;
  const parsed = q ? parseSearch(q) : null;
  const statusFilter: Status = parsed?.fields.has('status') ? 'all' : status;
  // Without a `sort`, a search with words ranks by relevance, and browsing goes by volume.
  // The menu offers the default as "" (no `sort`), so a new search goes back to best match.
  const words = rankTerms(parsed?.node ?? null).length > 0;
  // Browsing, the most traded first (Tobias, 2026-12-03; before, the latest activity, #171).
  const defaultSort: MarketSort = words ? 'relevance' : 'volume';
  // Trending is a section of its own, not an order of the full list.
  const sorts = MARKET_SORTS.filter((s) => (s !== 'relevance' || words) && s !== defaultSort && s !== 'trending');
  const sort = sorts.find((s) => s === one(sp.sort));
  // The tag searched for alone, to mark it in the tag list.
  const tagFilter = parsed?.node?.kind === 'tag' && parsed.node.op === '=' ? parsed.node.value : undefined;
  return { status, statuses, q, typed, tags, match, parsed, statusFilter, words, defaultSort, sorts, sort, tagFilter };
}
export type HomeQuery = ReturnType<typeof homeQuery>;

/** What decides which markets the main list has: its status and its search, with the filter bar's tags and statuses in it. */
const listScope = (h: HomeQuery) => ({ status: h.statusFilter, q: h.q });

/**
 * The filter the filter bar's Tag list is counted under (#336), or `null` when it shows every tag with the plain counts.
 * With tags chosen as "and", a tag can only narrow the list, so the Tag list offers the tags the list still has, each
 * with the number of problems the list would show with it added (`listTagFacets`): the filter is the list's own. With
 * none chosen, or "any of them", where a tag only widens the list, nothing is left out and nothing is recounted: the
 * bar looks as it did, and reads the one cheap count of all problems.
 */
export function tagFacetFilter(h: HomeQuery): ReturnType<typeof listScope> | null {
  return h.tags.length > 0 && h.match === 'and' ? listScope(h) : null;
}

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
  const semanticAllowed =
    rankedAllowed && h.words && (searchMode === 'embedding' || searchMode === 'hybrid')
      ? await searchBudget(new Request('https://search.local', { headers: reqHeaders }), me)
      : false;
  const pins = dashboard && me !== undefined && !h.q;
  const filter: Omit<MarketListFilter, 'cursor' | 'limit'> = {
    ...listScope(h),
    search: rankedAllowed ? searchMode : 'keyword',
    semanticAllowed,
    exceptHeldBy: pins ? me : undefined,
    exceptFollowedBy: pins ? me : undefined,
    grouped: true,
    sort: h.sort ?? h.defaultSort,
  };
  return { filter, pins };
}
