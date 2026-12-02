import { Funnel } from 'lucide-react';
import { defaultSearchMode } from '@/lib/search-ranking';
import { rankedSearchBudget, searchBudget } from '@/server/search-budget';
import Link from 'next/link';
import { cookies, headers } from 'next/headers';
import { OUTCOME } from '@/components/outcome';
import { GettingStarted, OnboardingStrip } from '@/components/GettingStarted';
import { HoldingPnl } from '@/components/HoldingPnl';
import { LoadMore } from '@/components/LoadMore';
import { TagLink } from '@/components/TagLink';
import type { MarketJson } from '@/components/market-types';
import { SearchSyntax } from '@/components/SearchSyntax';
import { ProblemCard } from '@/components/cards/Cards';
import type { CardJson } from '@/lib/cards';
import { cardsFor } from '@/server/cards';
import {
  Badge,
  BoxHeading,
  Button,
  Collapsible,
  EmptyState,
  Note,
  HoverPopover,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
  ScrollArea,
  SearchInput,
  SectionHeading,
  SortSelect,
} from '@/components/ui';
import { shares } from '@/lib/format';
import { problemPath } from '@/lib/links';
import { createPath } from '@/lib/paths';
import { MARKET_SORTS, asTextNote, parseSearch, rankTerms, type MarketSort } from '@/lib/query';
import { EXPLORED_COOKIE } from '@/lib/tutorial';
import { normalizeSearch, SEARCH_MAX_LENGTH } from '@/lib/search';
import { hasAgentKey } from '@/server/agent-codes';
import { toWire } from '@/server/api/http';
import { viewerFromHeaders } from '@/server/auth';
import { HeadlineArmCookie } from '@/components/HeadlineArm';
import { HEADLINE_COOKIE, HEADLINES, headlineArm } from '@/lib/headline';
import {
  accountPositions,
  countMarkets,
  heldShares,
  listMarkets,
  listTags,
  type HeldShares,
  type MarketListFilter,
  type MarketView,
} from '@/server/views';

/** The status filter, default first. `closed`: past its due date, waiting for verdicts. */
const STATUSES = ['open', 'closed', 'resolved', 'all'] as const;
type Status = (typeof STATUSES)[number];
const STATUS_LABELS: Record<Status, string> = { open: 'Open', closed: 'Closed', resolved: 'Resolved', all: 'All' };

/** The list's orders (`lib/query.ts` `MARKET_SORTS`), as the sort menu names them. */
const SORT_LABELS: Record<MarketSort, string> = {
  relevance: 'Best match',
  new: 'Newest',
  participants: 'Most participants this week',
  ending: 'Ending soon',
  active: 'Recently active',
  trending: 'Trending',
};

/** Markets per page in the main list, and in each section pinned above it. */
const PAGE = 50;
const SECTION_PAGE = 10;
/**
 * The main list scrolls on (#243): `?shown=` says how many of its markets to render, a page more each time the end
 * comes into view. Bounded, so one request can't ask for every market at once.
 */
const SHOWN_MAX = 1000;

/** `?shown=`, as a whole number of pages between one and `SHOWN_MAX`. */
function shownOf(v: string | undefined): number {
  const n = Number.parseInt(v ?? '', 10);
  if (!Number.isFinite(n) || n <= PAGE) return PAGE;
  return Math.min(Math.ceil(n / PAGE) * PAGE, SHOWN_MAX);
}
/** The most used tags shown above the list, and how many "more" opens; `GET /api/v1/tags` has them all. */
const TAGS_SHOWN = 3;
const TAGS_MORE = 50;
/** Cookies remembering whether a section was left collapsed. */
const POSITIONS_COOKIE = 'home_positions_open';
/** Whether the dashboard's four onboarding steps were left open (#78): folded away, they stay folded on a reload. */
export const ONBOARDING_COOKIE = 'home_onboarding_open';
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
 * Below them every other market, a page at a time, the recently active first (#171: one page for all
 * markets, the viewer's own first, in place of a trending few and a separate markets page).
 * A problem is listed in one section only: held beats followed beats the rest.
 * Every section has one row per problem; "My positions" names each market held on it.
 */
export async function MarketsView({
  searchParams,
  mode,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
  /**
   * `dashboard` (`/`): what to know, then the viewer's positions, the problems they follow and the trending ones.
   * `markets` (`/markets`, "Markets" in the header): every market, searched, filtered and sorted (#76, #78).
   */
  mode: 'dashboard' | 'markets';
}) {
  const sp = await searchParams;
  // One page for every market and the viewer's own (#171): `/markets` redirects here.
  const dashboard = mode === 'dashboard';
  const base = '/';
  const status: Status = (STATUSES as readonly string[]).includes(one(sp.status) ?? '')
    ? (one(sp.status) as Status)
    : 'open';
  // The search syntax (`lib/query.ts`). A `status:` in the query says where to
  // look, so the page's own status filter steps aside.
  const q = normalizeSearch(one(sp.q)) ?? undefined;
  const parsed = q ? parseSearch(q) : null;
  const asTextHint = parsed ? asTextNote(parsed.asText) : null;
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
  const account = (await viewerFromHeaders(await headers()))?.account;
  const me = account?.id;
  // Positions and following are the dashboard's; the markets page lists everything.
  const searchMode = defaultSearchMode();
  const rankedAllowed =
    !words || searchMode === 'keyword' || (sort !== undefined && sort !== 'relevance') || (await rankedSearchBudget());
  const semanticAllowed =
    rankedAllowed && words && (searchMode === 'embedding' || searchMode === 'hybrid')
      ? await searchBudget(new Request('https://search.local', { headers: await headers() }), me)
      : false;
  const pins = dashboard && me !== undefined && !q;
  const shown = shownOf(one(sp.shown));
  const except = { exceptHeldBy: pins ? me : undefined, exceptFollowedBy: pins ? me : undefined };

  // Getting started until the viewer finishes the tutorial, illustrated with the most traded open market;
  // then onboarding an AI agent, until they have one. Read alongside the lists, which it doesn't wait on.
  const explored = (await cookies()).get(EXPLORED_COOKIE)?.value === '1';
  const onboarding = (async () => {
    const tutorial = account && (await hasAgentKey(account)) ? null : explored ? 'agent' : 'start';
    return { tutorial, example: tutorial === 'start' ? await tutorialExample() : undefined };
  })();
  const [held, followed, all, tags, { tutorial, example }] = await Promise.all([
    // One row per problem, like the other lists; the row lists every market held on it.
    pins ? section({ status, heldBy: me, grouped: true }, one(sp.hcursor), SECTION_PAGE) : null,
    // Grouped, `exceptHeldBy` leaves out every problem with a market in "My positions".
    pins ? section({ status, followedBy: me, exceptHeldBy: me, grouped: true }, one(sp.fcursor), SECTION_PAGE) : null,
    // One row per problem: its next deadline, with how many markets it has.
    section(
      {
        status: statusFilter,
        q,
        search: rankedAllowed ? searchMode : 'keyword',
        semanticAllowed,
        ...except,
        grouped: true,
        sort: sort ?? defaultSort,
      },
      undefined,
      shown,
    ),
    listTags({ limit: TAGS_MORE }),
    onboarding,
  ]);
  // The cards, the viewer's holdings and their positions need only the lists, so they are read together.
  const heldOn = held && me && held.items.length > 0 ? held.items.map((m) => m.problem.id) : null;
  const [cardList, holdings, positions] = await Promise.all([
    cardsFor([...(held?.items ?? []), ...(followed?.items ?? []), ...all.items]),
    heldOn && me ? heldShares(me, heldOn, status) : undefined,
    heldOn && me ? accountPositions(me) : [],
  ]);
  const cards = new Map(cardList.map((c) => [c.focus, c]));
  // Each holding's P/L, as the portfolio works it out (`positionChange`), by market and outcome:
  // only while the market trades, what selling it all would pay against what it cost.
  const pnl = new Map<string, { change: bigint; basis: bigint }>();
  if (holdings && holdings.size > 0)
    for (const p of positions)
      if (p.saleValueMicro !== null)
        pnl.set(`${p.marketId}:${p.outcome}`, { change: p.saleValueMicro - p.costBasisMicro, basis: p.costBasisMicro });
  const cookieJar = await cookies();
  const positionsOpen = cookieJar.get(POSITIONS_COOKIE)?.value !== '0';
  const followingOpen = cookieJar.get(FOLLOWING_COOKIE)?.value !== '0';
  const onboardingOpen = cookieJar.get(ONBOARDING_COOKIE)?.value !== '0';
  // The headline's A/B arm (#171), kept in a cookie once shown.
  const headline = headlineArm(cookieJar.get(HEADLINE_COOKIE)?.value);

  // Filter links keep the search and go back to the first page of every list;
  // a section's "more" link keeps the others' pages.
  const href = (patch: Record<string, string | undefined>) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries({ status, q, sort, ...patch })) if (v) params.set(k, v);
    if (params.get('status') === 'open') params.delete('status');
    if (params.get('sort') === defaultSort) params.delete('sort');
    params.delete('list');
    const s = params.toString();
    return s ? `${base}?${s}` : base;
  };
  const cursors = {
    shown: shown > PAGE ? String(shown) : undefined,
    hcursor: one(sp.hcursor),
    fcursor: one(sp.fcursor),
  };
  const pageHref = (key: 'hcursor' | 'fcursor', anchor: string) => (cursor: string | undefined) =>
    `${href({ ...cursors, [key]: cursor })}${anchor}`;

  const search = (
    // A plain GET form, so search works without JavaScript. It filters as it is typed (#78): on the dashboard, by
    // moving to the markets page, whose box takes over the typing.
    <form id="search" action="/" method="get" role="search" className="flex gap-2">
      <SearchInput
        live="navigate"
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
      {
        <Filters
          sorts={[undefined, ...sorts].map((s) => ({
            label: SORT_LABELS[s ?? defaultSort],
            href: href({ sort: s }),
            current: s === sort,
          }))}
          statuses={STATUSES.map((s) => ({ label: s, href: href({ status: s }), current: s === status }))}
          active={status !== 'open' || sort !== undefined}
        />
      }
    </form>
  );

  return (
    <main>
      {dashboard ? (
        <>
          {/* What it is, in a line, and how it works, in four steps (#78), in place of a title and an abstract.
              It all folds away under "How it works" by "Hide distractions" below it, remembered in a cookie so a reload
              renders it folded. */}
          <Collapsible
            id="how-it-works"
            cookie={ONBOARDING_COOKIE}
            open={onboardingOpen}
            summary="How it works"
            dismiss="Hide distractions"
            className="peer mb-6"
            summaryClassName="mt-0"
          >
            <div className={tutorial ? 'mb-6 px-11 text-center' : 'px-11 text-center'}>
              <h1 className="font-serif text-[clamp(1.75rem,5vw,2.5rem)] leading-tight font-normal">
                {HEADLINES[headline].title}
              </h1>
              <p className="mt-1.5 text-[16px] text-subtle">{HEADLINES[headline].subtitle}</p>
              <HeadlineArmCookie arm={headline} />
              <p className="mt-1 font-sans text-[13px] text-muted">
                <a href={REPOSITORY_URL} className="hover:underline">
                  Source on GitHub
                </a>{' '}
                ·{' '}
                <Link href="/about" className="hover:underline">
                  About
                </Link>
              </p>
            </div>
            {tutorial && <OnboardingStrip example={example} signedIn={me !== undefined} />}
          </Collapsible>
          {/* Folded, the tutorial is gone but the agent's onboarding stays until the account has an agent (#262):
              shown only while the box above is closed, by CSS, so it follows the fold without a reload. */}
          {tutorial && (
            <div className="-mt-4 mb-6 flex flex-wrap items-center justify-between gap-3 border border-rule bg-card px-4 py-3 peer-open:hidden">
              <div>
                <h2 className="font-serif text-[17px] leading-snug font-normal text-ink">Let your agent trade</h2>
                <p className="mt-0.5 text-[14px] leading-snug text-subtle">
                  {me !== undefined
                    ? 'Paste one prompt into your AI agent and it trades for you.'
                    : 'Paste one prompt into your AI agent: it signs you in and trades for you.'}
                </p>
              </div>
              <GettingStarted example={example} signedIn={me !== undefined} agentOnly button />
            </div>
          )}
        </>
      ) : null}
      <>
        {search}

        {parsed && parsed.errors.length > 0 && <Note ok={false}>Ignored: {parsed.errors.join('; ')}</Note>}
        {/* Not an error: the search went ahead with the text. Most people search before reading the syntax (#275). */}
        {asTextHint && (
          <p role="status" className="mt-2 font-sans text-[13px] text-muted">
            {asTextHint.text} <code className="font-mono text-ink">{asTextHint.quoted}</code>
          </p>
        )}

        <div className="mt-2 mb-4 flex flex-wrap items-baseline gap-x-4 gap-y-1.5 font-sans text-[13px] text-muted">
          {q && (
            <span>
              {all.semantic ? 'Top matches: ' : all.candidateCount !== undefined ? 'Top keyword matches: ' : ''}
              {all.total.toLocaleString('en')} {all.total === 1 ? 'result' : 'results'} for “{q}”
              {statusFilter !== 'all' && `, ${statusFilter}`}.
            </span>
          )}
          {/* The most used tags on the left; Sort and Filter on the right. */}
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
          {/* Sort and Filter side by side, the same menu each (#158). Part of the search form: changing either
                searches again, keeping the words. Keyed by their value: Next keeps a page's client state when only
                the query changes. */}
          <div className="flex items-center gap-4 narrow:hidden">
            <SortSelect
              key={`sort-${sort ?? ''}`}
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
            <SortSelect
              label="Filter"
              key={`status-${status}`}
              name="status"
              form="search"
              defaultValue={status === 'open' ? '' : status}
              autoComplete="off"
              submitOnChange
            >
              {STATUSES.map((s) => (
                <option key={s} value={s === 'open' ? '' : s}>
                  {STATUS_LABELS[s]}
                </option>
              ))}
            </SortSelect>
          </div>
        </div>
      </>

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
          <MarketList items={held.items} cards={cards} holdings={holdings} pnl={pnl} />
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
          <MarketList items={followed.items} cards={cards} />
          <More paged={followed.paged} next={followed.nextCursor} href={pageHref('fcursor', '#following')} />
        </Collapsible>
      )}

      {(held?.total ?? 0) + (followed?.total ?? 0) > 0 && (
        <SectionHeading as="h2" className="mt-7 mb-2">
          {q ? 'Other matches' : 'All markets'}
        </SectionHeading>
      )}
      {all.total === 0 && (
        <EmptyState>
          {q ? (
            <>
              No {status === 'all' ? '' : `${status} `}markets match “{q}”.
            </>
          ) : status === 'open' ? (
            <>
              No open markets yet. <Link href={createPath}>Open one</Link>.
            </>
          ) : (
            <>No {status === 'all' ? '' : `${status} `}markets.</>
          )}
        </EmptyState>
      )}
      {all.total > 0 && (
        <section id="all">
          <MarketList items={all.items} cards={cards} />
          {all.nextCursor && shown < SHOWN_MAX && (
            <LoadMore href={href({ ...cursors, shown: String(shown + PAGE) })} shown={all.items.length} />
          )}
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
    // Opens at once on hover, as well as on a click (#78).
    <HoverPopover
      asChild
      align="end"
      className="w-[min(520px,calc(100vw-32px))] text-xs leading-normal text-muted"
      trigger={
        <Button type="button" variant="ghost" size="sm" aria-label="Search syntax" className="narrow:hidden">
          ?
        </Button>
      }
    >
      <SearchSyntax />
    </HoverPopover>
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
      <PopoverContent align="end" className="p-0 font-sans text-[13px]">
        <ScrollArea axis="y" scrollClassName="flex max-h-[70vh] flex-col gap-3 p-3.5">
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
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
}

/** "more" beside the top tags: the top {@link TAGS_MORE}, most used first, in a popover. */
function MoreTags({ tags, current }: { tags: { tag: string; problems: number }[]; current: string | undefined }) {
  return (
    // Opens at once on hover, as well as on a click (#78).
    <HoverPopover
      asChild
      align="start"
      className="w-[min(520px,calc(100vw-32px))]"
      trigger={
        <Button type="button" variant="link" className="ml-0.5 text-xs">
          more
        </Button>
      }
    >
      <p className="mb-2 font-sans text-xs text-muted">
        {tags.length === TAGS_MORE ? `The ${TAGS_MORE} most used tags` : 'Every tag'}, most used first
      </p>
      <ScrollArea axis="y" scrollClassName="flex max-h-[60vh] flex-wrap gap-1.5 font-sans text-xs">
        {tags.map((t) => (
          <TagLink key={t.tag} tag={t.tag} current={current === t.tag} count={t.problems} />
        ))}
      </ScrollArea>
    </HoverPopover>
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
  cards,
  holdings,
  pnl,
}: {
  items: MarketView[];
  /** Each row's card, by the row's market id (`cardsFor`). */
  cards: Map<string, CardJson>;
  /** The viewer's shares on each problem, for "My positions". */
  holdings?: Map<string, HeldShares[]>;
  /** Their P/L, by `marketId:outcome`. */
  pnl?: Map<string, { change: bigint; basis: bigint }>;
}) {
  return (
    // Two columns of wide cards (issue #77); one on a phone.
    <ul className="grid gap-3 md:grid-cols-2">
      {items.map((m) => {
        const card = cards.get(m.id);
        const held = holdings?.get(m.problem.id);
        return (
          card && (
            <li key={m.id} className="[&>article]:h-full">
              <ProblemCard card={card} size="wide">
                {(m.creatorBanned || m.challenge.creatorBanned) && (
                  // Whoever opened the market or made its challenge is banned (issue #80).
                  <Badge tone="down" className="relative z-10 mt-1.5 inline-block">
                    creator banned
                  </Badge>
                )}
                {held && held.length > 0 && <Holdings m={m} held={held} pnl={pnl} />}
              </ProblemCard>
            </li>
          )
        );
      })}
    </ul>
  );
}

/** Under a card in "My positions": one line per holding, the next deadline first. */
function Holdings({
  m,
  held,
  pnl,
}: {
  m: MarketView;
  held: HeldShares[];
  pnl?: Map<string, { change: bigint; basis: bigint }>;
}) {
  return (
    // Side by side, wrapping, so they use the card's width (#78).
    <ul
      aria-label="Your positions"
      className="mt-2 flex flex-wrap gap-x-4 gap-y-1 border-t border-rule-soft pt-2 font-sans text-xs"
    >
      {held.map((h) => (
        <li key={`${h.marketId}:${h.outcome}`} className="whitespace-nowrap">
          <span className="font-mono">{shares(h.sharesMicro, 2)}</span>{' '}
          <span className={OUTCOME[h.outcome].text}>{h.outcome.toUpperCase()}</span>{' '}
          <Link href={problemPath(m.problem, h.marketSlug)} className="relative z-10 text-muted hover:underline">
            @ {h.market}
          </Link>
          <Pnl of={pnl?.get(`${h.marketId}:${h.outcome}`)} />
        </li>
      ))}
    </ul>
  );
}

/** A holding's P/L beside it, green or red; a click shows it in the currency (`HoldingPnl`). */
function Pnl({ of }: { of?: { change: bigint; basis: bigint } }) {
  if (!of) return null;
  return (
    <>
      {' '}
      <span className="relative z-10">
        <HoldingPnl changeMicro={of.change.toString()} basisMicro={of.basis.toString()} />
      </span>
    </>
  );
}

/** The platform's source; private until launch, so the link 404s for visitors until then. */
const REPOSITORY_URL = 'https://github.com/theproofnetwork/proofexchange.org';
