import { defaultSearchMode } from '@/lib/search-ranking';
import { Fine } from '@/components/ui';
import { rankedSearchBudget, searchBudget } from '@/server/search-budget';
import { Funnel } from 'lucide-react';
import Link from 'next/link';
import { cookies, headers } from 'next/headers';
import { OUTCOME } from '@/components/outcome';
import type { OutcomeLabel } from '@/components/market-types';
import { DueIn } from '@/components/DueIn';
import { GettingStarted } from '@/components/GettingStarted';
import { HoldingPnl } from '@/components/HoldingPnl';
import { TagLink } from '@/components/TagLink';
import type { MarketJson } from '@/components/market-types';
import { SearchSyntax } from '@/components/SearchSyntax';
import {
  BoxHeading,
  Button,
  Badge,
  Collapsible,
  EmptyState,
  Note,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
  RuledList,
  SearchInput,
  SectionHeading,
  SortSelect,
} from '@/components/ui';
import { day, money, shares } from '@/lib/format';
import { problemPath } from '@/lib/links';
import { shortId } from '@/lib/problem-numbers';
import { MARKET_SORTS, parseSearch, rankTerms, type MarketSort } from '@/lib/query';
import { EXPLORED_COOKIE } from '@/lib/tutorial';
import { normalizeSearch, SEARCH_MAX_LENGTH } from '@/lib/search';
import { hasAgentKey } from '@/server/agent-codes';
import { toWire } from '@/server/api/http';
import { viewerFromHeaders } from '@/server/auth';
import {
  accountPositions,
  countMarkets,
  heldShares,
  listMarkets,
  listTags,
  problemMarketCounts,
  type HeldShares,
  type MarketListFilter,
  type MarketView,
} from '@/server/views';

export const dynamic = 'force-dynamic';

/** The status filter, default first. `closed`: past its due date, waiting for verdicts. */
const STATUSES = ['open', 'closed', 'resolved', 'all'] as const;
type Status = (typeof STATUSES)[number];

/** The list's orders (`lib/query.ts` `MARKET_SORTS`), as the sort menu names them. */
const SORT_LABELS: Record<MarketSort, string> = {
  relevance: 'Best match',
  new: 'Newest',
  participants: 'Most participants this week',
  ending: 'Ending soon',
  active: 'Recently active',
};

/** Markets per page in the main list, and in each section pinned above it. */
const PAGE = 50;
const SECTION_PAGE = 10;
/** The most used tags shown above the list, and how many "more" opens; `GET /api/v1/tags` has them all. */
const TAGS_SHOWN = 3;
const TAGS_MORE = 50;
/** Cookies remembering whether a section was left collapsed. */
const POSITIONS_COOKIE = 'home_positions_open';
const FOLLOWING_COOKIE = 'home_following_open';

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/** A page of a list, and how many match in all. */
async function section(filter: Omit<MarketListFilter, 'cursor' | 'limit'>, cursor: string | undefined, limit: number) {
  const [page, total] = await Promise.all([
    listMarkets({ ...filter, summary: true, cursor, limit }),
    countMarkets(filter),
  ]);
  return { ...page, total: page.candidateCount ?? total, paged: cursor !== undefined };
}

/**
 * The home page, after acceptodds': a search, a status filter, the most used
 * tags, and, for a signed-in viewer who is not searching, the markets they
 * hold shares in and then the problems they follow, pinned above the rest.
 * A problem is listed in one section only: held beats followed beats all.
 * Every section has one row per problem; "My positions" names each market held on it.
 */
export default async function Home({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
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
  const defaultSort: MarketSort = words ? 'relevance' : 'new';
  const sorts = MARKET_SORTS.filter((s) => (s !== 'relevance' || words) && s !== defaultSort);
  const sort = sorts.find((s) => s === one(sp.sort));
  // The tag searched for alone, to mark it in the tag list.
  const tagFilter = parsed?.node?.kind === 'tag' && parsed.node.op === '=' ? parsed.node.value : undefined;
  const account = (await viewerFromHeaders(await headers()))?.account;
  const me = account?.id;
  const requestedSearch = one(sp.search);
  const searchChoice = requestedSearch === 'keyword' || requestedSearch === 'bm25' ? requestedSearch : undefined;
  const mode = searchChoice ?? defaultSearchMode();
  const rankedAllowed =
    !words || mode === 'keyword' || (sort !== undefined && sort !== 'relevance') || (await rankedSearchBudget());
  const semanticAllowed =
    rankedAllowed && words && (mode === 'embedding' || mode === 'hybrid')
      ? await searchBudget(new Request('https://search.local', { headers: await headers() }), me)
      : false;
  const pins = me !== undefined && !q;

  const [held, followed, all, tags] = await Promise.all([
    // One row per problem, like the other lists; the row lists every market held on it.
    pins ? section({ status, heldBy: me, grouped: true }, one(sp.hcursor), SECTION_PAGE) : null,
    // Grouped, `exceptHeldBy` leaves out every problem with a market in "My positions".
    pins ? section({ status, followedBy: me, exceptHeldBy: me, grouped: true }, one(sp.fcursor), SECTION_PAGE) : null,
    // One row per problem: its next deadline, with how many markets it has.
    section(
      {
        status: statusFilter,
        q,
        search: rankedAllowed ? mode : 'keyword',
        semanticAllowed,
        exceptHeldBy: pins ? me : undefined,
        exceptFollowedBy: pins ? me : undefined,
        grouped: true,
        sort,
      },
      one(sp.cursor),
      PAGE,
    ),
    listTags({ limit: TAGS_MORE }),
  ]);
  const marketCounts = await problemMarketCounts([...all.items, ...(followed?.items ?? [])]);
  const holdings =
    held && me
      ? await heldShares(
          me,
          held.items.map((m) => m.problem.id),
          status,
        )
      : undefined;
  // Each holding's P/L, as the portfolio works it out (`positionChange`), by market and outcome:
  // only while the market trades, what selling it all would pay against what it cost.
  const pnl = new Map<string, { change: bigint; basis: bigint }>();
  if (holdings && holdings.size > 0 && me)
    for (const p of await accountPositions(me))
      if (p.saleValueMicro !== null)
        pnl.set(`${p.marketId}:${p.outcome}`, { change: p.saleValueMicro - p.costBasisMicro, basis: p.costBasisMicro });
  // Getting started until the viewer finishes the tutorial, illustrated with the most traded open market;
  // then onboarding an AI agent, until they have one.
  const explored = (await cookies()).get(EXPLORED_COOKIE)?.value === '1';
  const tutorial = account && (await hasAgentKey(account)) ? null : explored ? 'agent' : 'start';
  const example = tutorial === 'start' ? await tutorialExample() : undefined;
  const cookieJar = await cookies();
  const positionsOpen = cookieJar.get(POSITIONS_COOKIE)?.value !== '0';
  const followingOpen = cookieJar.get(FOLLOWING_COOKIE)?.value !== '0';
  const pinnedCount = (held?.total ?? 0) + (followed?.total ?? 0);

  // Filter links keep the search and go back to the first page of every list;
  // a section's "more" link keeps the others' pages.
  const href = (patch: Record<string, string | undefined>) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries({ status, q, sort, search: searchChoice, ...patch })) if (v) params.set(k, v);
    if (params.get('status') === 'open') params.delete('status');
    if (params.get('sort') === defaultSort) params.delete('sort');
    const s = params.toString();
    return s ? `/?${s}` : '/';
  };
  const cursors = { cursor: one(sp.cursor), hcursor: one(sp.hcursor), fcursor: one(sp.fcursor) };
  const pageHref = (key: keyof typeof cursors, anchor: string) => (cursor: string | undefined) =>
    `${href({ ...cursors, [key]: cursor })}${anchor}`;

  return (
    <main>
      <h1 className="mb-4 text-center font-serif text-[clamp(1.75rem,5vw,2.25rem)] font-normal">Lean Markets</h1>
      {tutorial && (
        <div className="-mt-2 mb-5 text-center">
          <GettingStarted example={example} signedIn={me !== undefined} agentOnly={tutorial === 'agent'} />
        </div>
      )}
      <Abstract />
      {/* A plain GET form, so search works without JavaScript. */}
      <form id="search" action="/" method="get" role="search" className="flex gap-2">
        {status !== 'open' && <input type="hidden" name="status" value={status} />}
        {searchChoice && <input type="hidden" name="search" value={searchChoice} />}
        <SearchInput
          name="q"
          defaultValue={q ?? ''}
          maxLength={SEARCH_MAX_LENGTH}
          aria-label="Search markets"
          placeholder="Search markets"
        />
        <Button type="submit" variant="secondary" size="md">
          Search
        </Button>
        <SearchHelp />
        {/* On a phone the sort and status fold into this one menu, with the search syntax. */}
        <Filters
          sorts={[undefined, ...sorts].map((s) => ({
            label: SORT_LABELS[s ?? defaultSort],
            href: href({ sort: s }),
            current: s === sort,
          }))}
          statuses={STATUSES.map((s) => ({ label: s, href: href({ status: s }), current: s === status }))}
          active={status !== 'open' || sort !== undefined}
        />
      </form>

      {q && (
        <nav aria-label="Search method" className="mt-2 flex flex-wrap items-center gap-1">
          {(['keyword', 'bm25'] as const).map((method) => (
            <Button key={method} asChild size="sm" variant={mode === method ? 'secondary' : 'ghost'}>
              <Link
                href={href({ search: method })}
                aria-current={mode === method ? 'true' : undefined}
                prefetch={false}
              >
                {method === 'keyword' ? 'Keyword' : 'BM25'}
              </Link>
            </Button>
          ))}
          {mode === 'bm25' && all.searchMode === 'keyword' && (
            <Fine>
              {rankedAllowed ? 'Showing keyword results for this query.' : 'BM25 is busy. Showing keyword results.'}
            </Fine>
          )}
        </nav>
      )}

      {parsed && parsed.errors.length > 0 && <Note ok={false}>Ignored: {parsed.errors.join('; ')}</Note>}

      <div className="mt-2 mb-2 flex flex-wrap items-baseline gap-x-4 gap-y-1.5 font-sans text-[13px] text-muted">
        {q && (
          <span>
            {all.candidateCount !== undefined && 'Top '}
            {all.total.toLocaleString('en')} {all.total === 1 ? 'result' : 'results'} for “{q}”
            {statusFilter !== 'all' && `, ${statusFilter}`}.{' '}
            <Button asChild variant="link">
              <Link href={href({ q: undefined })}>clear</Link>
            </Button>
          </span>
        )}
        {/* The most used tags on the left; the status, then the sort, on the right. */}
        {tags.length > 0 && (
          <nav aria-label="Tags" className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1.5 text-xs">
            <span className="mr-0.5">Tags:</span>
            {tags.slice(0, TAGS_SHOWN).map((t) => (
              <TagLink key={t.tag} tag={t.tag} current={tagFilter === t.tag} count={t.problems} />
            ))}
            {tags.length > TAGS_SHOWN && <MoreTags tags={tags} current={tagFilter} />}
          </nav>
        )}
        <span className="flex-1" />
        <nav aria-label="Status" className="flex flex-wrap gap-x-3 gap-y-1 narrow:hidden">
          {STATUSES.map((s) => (
            <Link
              key={s}
              href={href({ status: s })}
              aria-current={s === status ? 'true' : undefined}
              className={s === status ? 'font-semibold text-ink' : 'text-muted hover:text-ink'}
            >
              {s}
            </Link>
          ))}
        </nav>
        {/* Part of the search form: changing it searches again, keeping the words and the status. */}
        {/* Keyed by the sort: Next keeps a page's client state when only the query changes. */}
        <SortSelect
          className="narrow:hidden"
          key={sort ?? ''}
          name="sort"
          form="search"
          defaultValue={sort ?? ''}
          autoComplete="off"
          submitOnChange
        >
          <option value="">{SORT_LABELS[defaultSort]}</option>
          {sorts.map((s) => (
            <option key={s} value={s}>
              {SORT_LABELS[s]}
            </option>
          ))}
        </SortSelect>
      </div>

      {all.total + pinnedCount === 0 && (
        <EmptyState>
          {q ? (
            <>
              No {status === 'all' ? '' : `${status} `}markets match “{q}”.
            </>
          ) : status === 'open' ? (
            <>
              No open markets yet. Open one through <code className="font-mono text-sm">POST /api/v1/markets</code>.
            </>
          ) : (
            <>No {status === 'all' ? '' : `${status} `}markets.</>
          )}
        </EmptyState>
      )}

      {held && held.total > 0 && (
        <Collapsible
          id="positions"
          cookie={POSITIONS_COOKIE}
          open={positionsOpen}
          summary={
            <>
              My positions <span className="font-normal">({held.total})</span>
            </>
          }
        >
          <MarketList items={held.items} holdings={holdings} pnl={pnl} />
          <More paged={held.paged} next={held.nextCursor} href={pageHref('hcursor', '#positions')} />
        </Collapsible>
      )}

      {followed && followed.total > 0 && (
        <Collapsible
          id="following"
          cookie={FOLLOWING_COOKIE}
          open={followingOpen}
          summary={
            <>
              Following <span className="font-normal">({followed.total})</span>
            </>
          }
        >
          <MarketList items={followed.items} marketCounts={marketCounts} />
          <More paged={followed.paged} next={followed.nextCursor} href={pageHref('fcursor', '#following')} />
        </Collapsible>
      )}

      {all.total > 0 && (
        <section id="all">
          {pinnedCount > 0 ? (
            <SectionHeading as="h2" className="mt-7 mb-2">
              All markets <span className="font-normal">({all.total.toLocaleString('en')})</span>
            </SectionHeading>
          ) : (
            <div className="h-3.5" />
          )}
          <MarketList items={all.items} marketCounts={marketCounts} />
          <More paged={all.paged} next={all.nextCursor} href={pageHref('cursor', pinnedCount > 0 ? '#all' : '')} />
        </section>
      )}
    </main>
  );
}

/** The open market with the most volume among the newest, in its wire form, for the tutorial's illustrations. */
async function tutorialExample(): Promise<MarketJson | undefined> {
  const { items } = await listMarkets({ status: 'open', limit: 50, summary: true });
  const traded = items.filter((m) => m.orderCount > 0);
  if (traded.length === 0) return undefined;
  const busiest = traded.reduce((a, b) => (b.volumeMicro > a.volumeMicro ? b : a));
  return toWire(busiest) as MarketJson;
}

/** The search syntax (`lib/query.ts`), behind a `?` beside the Search button. */
function SearchHelp() {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          title="Search syntax"
          aria-label="Search syntax"
          className="narrow:hidden"
        >
          ?
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="text-xs leading-normal text-muted">
        <SearchSyntax />
      </PopoverContent>
    </Popover>
  );
}

/** A choice in the {@link Filters} menu: a plain link, so it works without JavaScript. */
type FilterChoice = { label: string; href: string; current: boolean };

/**
 * On a narrow screen, the sort, the status filter and the search syntax in one
 * menu behind a funnel beside Search (after acceptodds'), in place of the row
 * under the search bar. A dot on the funnel marks a sort or status other than
 * the default.
 */
function Filters({ sorts, statuses, active }: { sorts: FilterChoice[]; statuses: FilterChoice[]; active: boolean }) {
  const choices = (items: FilterChoice[]) => (
    <div className="flex flex-wrap gap-x-4 gap-y-2">
      {items.map((c) => (
        <PopoverClose key={c.href} asChild>
          <Link
            href={c.href}
            aria-current={c.current ? 'true' : undefined}
            className={c.current ? 'font-semibold text-ink' : 'text-muted hover:text-ink'}
          >
            {c.label}
          </Link>
        </PopoverClose>
      ))}
    </div>
  );
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          title="Filters and search syntax"
          aria-label={active ? 'Filters and search syntax (filtered)' : 'Filters and search syntax'}
          className="relative hidden narrow:flex narrow:items-center"
        >
          <Funnel aria-hidden="true" strokeWidth={1.5} className="size-5" />
          {active && <span className="absolute top-1 right-1 size-1.5 rounded-full bg-accent" />}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex max-h-[70vh] flex-col gap-3 overflow-y-auto font-sans text-[13px]">
        <div>
          <BoxHeading>Sort</BoxHeading>
          {choices(sorts)}
        </div>
        <div>
          <BoxHeading>Status</BoxHeading>
          {choices(statuses)}
        </div>
        <details className="border-t border-rule pt-2.5">
          <summary className="cursor-pointer text-ink">Search syntax</summary>
          <div className="mt-2 text-xs leading-normal text-muted">
            <SearchSyntax />
          </div>
        </details>
      </PopoverContent>
    </Popover>
  );
}

/** "more" beside the top tags: the top {@link TAGS_MORE}, most used first, in a popover. */
function MoreTags({ tags, current }: { tags: { tag: string; problems: number }[]; current: string | undefined }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="link" className="ml-0.5 text-xs">
          more
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start">
        <p className="mb-2 font-sans text-xs text-muted">
          {tags.length === TAGS_MORE ? `The ${TAGS_MORE} most used tags` : 'Every tag'}, most used first
        </p>
        <div className="flex max-h-[60vh] flex-wrap gap-1.5 overflow-y-auto font-sans text-xs">
          {tags.map((t) => (
            <TagLink key={t.tag} tag={t.tag} current={current === t.tag} count={t.problems} />
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** "← first page" once paged on, "more →" while there is a next page. Plain links, so no JavaScript is needed. */
function More({ paged, next, href }: { paged: boolean; next: string | null; href: (c?: string) => string }) {
  if (!paged && !next) return null;
  return (
    <nav aria-label="Pages" className="mt-3 flex justify-center gap-6 font-serif text-sm">
      {paged && (
        <Button asChild variant="quiet">
          <Link href={href(undefined)}>← first page</Link>
        </Button>
      )}
      {next && (
        <Button asChild variant="quiet">
          <Link href={href(next)} rel="next">
            more →
          </Link>
        </Button>
      )}
    </nav>
  );
}

function MarketList({
  items,
  marketCounts,
  holdings,
  pnl,
}: {
  items: MarketView[];
  marketCounts?: Map<string, number>;
  /** The viewer's shares on each problem, for "My positions". */
  holdings?: Map<string, HeldShares[]>;
  /** Their P/L, by `marketId:outcome`. */
  pnl?: Map<string, { change: bigint; basis: bigint }>;
}) {
  return (
    <RuledList className="border-t-0">
      {items.map((m) => (
        <MarketRow
          key={m.id}
          m={m}
          siblings={marketCounts?.get(m.id) ?? 1}
          held={holdings?.get(m.problem.id)}
          pnl={pnl}
        />
      ))}
    </RuledList>
  );
}

/**
 * A market, under its problem's title, linking to the problem's page with it
 * picked. `siblings` above 1 says its problem has that many markets, and the
 * due date says "(+n more)".
 */
function MarketRow({
  m,
  siblings,
  held,
  pnl,
}: {
  m: MarketView;
  siblings: number;
  held?: HeldShares[];
  pnl?: Map<string, { change: bigint; basis: bigint }>;
}) {
  const yes = m.outcomes.find((o) => o.label === 'yes') ?? m.outcomes[0];
  const resolved = m.status === 'resolved' ? (m.resolvedOutcome as OutcomeLabel | null) : null;
  const traded = /[1-9]/.test(money(m.volumeMicro, 0));
  return (
    // A faint highlight on hover, carried 8px past each side by a shadow so the text doesn't move.
    // The whole row opens the problem: the title's link covers it (`after:inset-0`), and the
    // links inside it (a holding's market, the tags) sit above that.
    <li className="relative flex min-h-16 items-center justify-between gap-4 py-3 transition-[background-color,box-shadow] hover:bg-highlight/60 hover:shadow-[-8px_0_0_color-mix(in_srgb,var(--color-highlight)_60%,transparent),8px_0_0_color-mix(in_srgb,var(--color-highlight)_60%,transparent)]">
      {/* The problem's short id (issue #38), a column of its own on the title's baseline. */}
      <div className="flex min-w-0 flex-1 items-baseline">
        <span className="w-10 shrink-0 font-mono text-xs text-faint sm:w-14 sm:text-[13px]">
          {shortId(m.problem.number)}
        </span>
        <div className="min-w-0 flex-1">
          <Link
            href={problemPath(m.problem, m.slug)}
            className="block truncate after:absolute after:inset-0 hover:underline"
          >
            {m.problem.title}
          </Link>
          {(m.creatorBanned || m.challenge.creatorBanned) && (
            // Whoever opened the market or made its challenge is banned (issue #80).
            <Badge tone="down" className="mt-0.5 inline-block">
              creator banned
            </Badge>
          )}
          {/* On a phone, the due date moves under the title. */}
          <div className="font-sans text-xs whitespace-nowrap text-muted sm:hidden">
            <Due m={m} siblings={siblings} />
          </div>
          {held && held.length > 0 && (
            // One line per holding, the next deadline first.
            <ul aria-label="Your positions" className="my-1.5 space-y-1 pl-3 font-sans text-xs">
              {held.map((h) => (
                <li key={`${h.marketId}:${h.outcome}`} className="whitespace-nowrap">
                  <span className="font-mono">{shares(h.sharesMicro, 2)}</span>{' '}
                  <span className={OUTCOME[h.outcome].text}>{h.outcome.toUpperCase()}</span>{' '}
                  <Link
                    href={problemPath(m.problem, h.marketSlug)}
                    className="relative z-10 text-muted hover:underline"
                  >
                    @ {h.market}
                  </Link>
                  <Pnl of={pnl?.get(`${h.marketId}:${h.outcome}`)} />
                </li>
              ))}
            </ul>
          )}
          {m.problem.tags.length > 0 && (
            <div className="relative z-10 mt-1 flex w-fit flex-wrap gap-1 font-sans text-xs">
              {m.problem.tags.map((t) => (
                <TagLink key={t} tag={t} />
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="shrink-0 text-right font-sans text-[13px] whitespace-nowrap text-muted max-sm:hidden">
        <Due m={m} siblings={siblings} />
      </div>
      {/* The odds (or the outcome), centred like the rest; the volume at the foot of the row, level with the tags. */}
      <div className="flex w-24 shrink-0 flex-col self-stretch text-right">
        <div className="flex flex-1 items-center justify-end">
          {resolved ? (
            <span className={`font-mono text-lg ${OUTCOME[resolved].text}`}>{resolved.toUpperCase()} ✓</span>
          ) : (
            yes && (
              <span className="font-mono text-lg">
                {Math.round(yes.price * 100)}%
                <span className="ml-1 font-sans text-xs text-muted">{yes.label.toUpperCase()}</span>
              </span>
            )
          )}
        </div>
        {/* Left out while nothing (that shows as more than \$0) has traded. */}
        {traded && (
          <div className="pb-0.5 font-sans text-[11px] whitespace-nowrap text-muted">
            volume {money(m.volumeMicro, 0)}
          </div>
        )}
      </div>
    </li>
  );
}

/** A holding's P/L beside it, green or red; a click shows it in the currency (`HoldingPnl`). */
function Pnl({ of }: { of?: { change: bigint; basis: bigint } }) {
  if (!of) return null;
  return (
    <>
      {' '}
      <HoldingPnl changeMicro={of.change.toString()} basisMicro={of.basis.toString()} />
    </>
  );
}

/**
 * The row's due date (or how it ended), and "(+2 more)" when its problem has
 * other markets: the row shows the one with the next deadline, and the problem's
 * page has the rest.
 */
function Due({ m, siblings }: { m: MarketView; siblings: number }) {
  return (
    <>
      {statusText(m)}
      {siblings > 1 && <span className="ml-1 text-faint">(+{siblings - 1} more)</span>}
    </>
  );
}

function statusText(m: MarketView): React.ReactNode {
  if (m.status === 'open') return <DueIn at={m.dueAt.toISOString()} />;
  if (m.status === 'closed') return `closed ${day(m.dueAt)}, verifying`;
  return m.resolvedAt ? `resolved ${day(m.resolvedAt)}` : 'resolved';
}

/** The platform's source; private until launch, so the link 404s for visitors until then. */
const REPOSITORY_URL = 'https://github.com/theproofnetwork/proofexchange.org';
/** Where the whitepaper lives: the PDF in the org's repo. */
const WHITEPAPER_URL = 'https://github.com/theproofnetwork/proofmarket-whitepaper/blob/main/main.pdf';

/** A paper-style abstract under the wordmark, ending in links to the source and the whitepaper. */
function Abstract() {
  return (
    <section aria-label="About" className="mx-auto mb-8 max-w-xl text-[15px] leading-relaxed">
      <p className="text-justify hyphens-auto">
        We run prediction markets on mathematical statements. Each market asks whether a theorem will be formally proved
        in Lean by its due date. Traders buy <span className="italic">yes</span> and <span className="italic">no</span>{' '}
        shares, and the price aggregates their beliefs into a probability. Resolution is mechanical: a submitted proof
        either passes the Lean checker or it does not, so no committee or oracle decides the outcome.{' '}
        <a href={REPOSITORY_URL} className="whitespace-nowrap text-accent hover:underline">
          Source on GitHub
        </a>
        {' · '}
        <a href={WHITEPAPER_URL} className="whitespace-nowrap text-accent hover:underline">
          Read the whitepaper
        </a>
      </p>
    </section>
  );
}
