import { Funnel } from 'lucide-react';
import Link from 'next/link';
import { cookies, headers } from 'next/headers';
import { FilterBar, type FilterField } from '@/components/FilterBar';
import { OUTCOME } from '@/components/outcome';
import { GettingStarted, OnboardingStrip } from '@/components/GettingStarted';
import { HoldingPnl } from '@/components/HoldingPnl';
import { CreatorBanned, ScrollingList } from '@/components/ScrollingList';
import { Bar, ListSkeleton } from '@/components/Skeleton';
import { Suspense } from 'react';
import { homeQuery, mainListFilter, one, PAGE, STATUSES, type HomeQuery, type Status } from '@/server/home-list';
import { homeTagOptions } from '@/server/home-tags';
import { TagLink } from '@/components/TagLink';
import type { MarketJson } from '@/components/market-types';
import { SearchSyntax } from '@/components/SearchSyntax';
import { ProblemCard } from '@/components/cards/Cards';
import type { CardJson } from '@/lib/cards';
import { cardsFor } from '@/server/cards';
import {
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
  cn,
} from '@/components/ui';
import { hrefWith, joinWords } from '@/lib/filters';
import { shares } from '@/lib/format';
import { problemPath, REPOSITORY_URL } from '@/lib/links';
import { createPath } from '@/lib/paths';
import { asTextNote, type MarketSort } from '@/lib/query';
import { EXPLORED_COOKIE } from '@/lib/tutorial';
import { SEARCH_MAX_LENGTH } from '@/lib/search';
import { hasAgentKey } from '@/server/agent-codes';
import { toWire } from '@/server/api/http';
import { viewerFromHeaders } from '@/server/auth';
import { HeadlineArmCookie } from '@/components/HeadlineArm';
import { InstitutionStrip } from '@/components/InstitutionStrip';
import { HEADLINE_COOKIE, HEADLINE_TEST_RUNNING, HEADLINES, headlineArm } from '@/lib/headline';
import { mightBeSignedIn } from '@/server/page-viewer';
import {
  accountPositions,
  countMarkets,
  heldShares,
  listMarkets,
  listTags,
  rankedInstitutions,
  type HeldShares,
  type MarketListFilter,
  type MarketView,
} from '@/server/views';

/** The status filter, default first. `closed`: past its due date, waiting for verdicts. */
const STATUS_LABELS: Record<Status, string> = { open: 'Open', closed: 'Closed', resolved: 'Resolved', all: 'All' };

/** The list's orders (`lib/query.ts` `MARKET_SORTS`), as the sort menu names them. */
const SORT_LABELS: Record<MarketSort, string> = {
  relevance: 'Best match',
  new: 'Newest',
  participants: 'Most participants this week',
  ending: 'Ending soon',
  active: 'Recently active',
  trending: 'Trending',
  uncertain: 'Most uncertain',
  likely: 'Most likely',
  unlikely: 'Least likely',
  resolved: 'Recently resolved',
  volume: 'Most volume',
};

/** What each order means, shown beside it in the "Order by" menu. */
const SORT_TITLES: Partial<Record<MarketSort, string>> = {
  relevance: 'How well the market matches the words searched',
  active: 'The latest trade or comment first',
  participants: 'Accounts that traded or commented in the last 7 days',
  uncertain: 'The YES price nearest 50%: where traders disagree most',
  likely: 'The highest YES price first: statements believed true',
  unlikely: 'The lowest YES price first: statements believed false',
  resolved: 'The latest resolution first',
  volume: 'The most traded first: the size of the orders in it',
};

/** Markets per page in the main list, and in each section pinned above it. */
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
/** The tags the filter bar can search: `GET /api/v1/tags` has them all. */
const TAGS_ALL = 500;
/** Tags suggested beside "Filter by" whatever their use, before the most used ones (as many as `TAGS_SHOWN`). */
const TAGS_PINNED = ['millennium problems'];
/** Cookies remembering whether a section was left collapsed. */
const POSITIONS_COOKIE = 'home_positions_open';
/** Whether the dashboard's four onboarding steps were left open (#78): folded away, they stay folded on a reload. */
const ONBOARDING_COOKIE = 'home_onboarding_open';
const FOLLOWING_COOKIE = 'home_following_open';

/** A page of a list, and how many match in all. */
async function section(filter: Omit<MarketListFilter, 'cursor' | 'limit'>, cursor: string | undefined, limit: number) {
  const [page, total] = await Promise.all([
    listMarkets({ ...filter, summary: true, cursor, limit }),
    countMarkets(filter),
  ]);
  return { ...page, total: page.candidateCount ?? total, paged: cursor !== undefined };
}

/** Every list on the page with its cards, the viewer's holdings and their P/L: the reads that wait on the database. */
async function readLists(h: HomeQuery, sp: Record<string, string | string[] | undefined>, dashboard: boolean) {
  const reqHeaders = await headers();
  const me = (await viewerFromHeaders(reqHeaders))?.account.id;
  const { filter, pins } = await mainListFilter(h, me, dashboard, reqHeaders);
  const shown = shownOf(one(sp.shown));
  const [held, followed, all] = await Promise.all([
    // One row per problem, like the other lists; the row lists every market held on it.
    pins ? section({ status: h.status, heldBy: me, grouped: true }, one(sp.hcursor), SECTION_PAGE) : null,
    // Grouped, `exceptHeldBy` leaves out every problem with a market in "My positions".
    pins
      ? section({ status: h.status, followedBy: me, exceptHeldBy: me, grouped: true }, one(sp.fcursor), SECTION_PAGE)
      : null,
    // One row per problem: its next deadline, with how many markets it has.
    section(filter, undefined, shown),
  ]);
  // The cards, the viewer's holdings and their positions need only the lists, so they are read together.
  const heldOn = held && me && held.items.length > 0 ? held.items.map((m) => m.problem.id) : null;
  const [cardList, holdings, positions] = await Promise.all([
    cardsFor([...(held?.items ?? []), ...(followed?.items ?? []), ...all.items]),
    heldOn && me ? heldShares(me, heldOn, h.status) : undefined,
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
  return { held, followed, all, cards, holdings, pnl, shown };
}
type Lists = Awaited<ReturnType<typeof readLists>>;

/**
 * The tutorial's state: getting started until the viewer finishes it, illustrated with the most traded open market;
 * then onboarding an AI agent, until they have one (`null` once they do).
 */
async function readOnboarding(explored: boolean) {
  const account = (await viewerFromHeaders(await headers()))?.account;
  const tutorial = account && (await hasAgentKey(account)) ? null : explored ? 'agent' : 'start';
  return {
    tutorial,
    signedIn: account !== undefined,
    example: tutorial === 'start' ? await tutorialExample() : undefined,
  };
}
type Onboarding = Awaited<ReturnType<typeof readOnboarding>>;

/**
 * The home page, after acceptodds': a search, a status filter, the most used
 * tags, and, for a signed-in viewer who is not searching, the markets they
 * hold shares in and then the problems they follow, pinned above the rest.
 * Below them every other market, a page at a time, the recently active first (#171: one page for all
 * markets, the viewer's own first, in place of a trending few and a separate markets page).
 * A problem is listed in one section only: held beats followed beats the rest.
 * Every section has one row per problem; "My positions" names each market held on it.
 *
 * What needs no database (the headline, "How it works", the search, sort and filter) is sent at once; the tags, the
 * tutorial's example and the lists each stream in on their own when read (#289), behind placeholders of their size.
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
  const h = homeQuery(sp);
  const { status, q, parsed, defaultSort, sorts, sort } = h;
  // Several tags are "or" only when asked: `?match=any`.
  const anyTag = h.tags.length > 1 && h.match === 'or';
  // A filter that can't be read was searched as text: say so, with how to quote it (#275).
  const asTextHint = parsed ? asTextNote(parsed.asText) : null;
  const shown = shownOf(one(sp.shown));
  const cookieJar = await cookies();
  const explored = cookieJar.get(EXPLORED_COOKIE)?.value === '1';
  const positionsOpen = cookieJar.get(POSITIONS_COOKIE)?.value !== '0';
  const followingOpen = cookieJar.get(FOLLOWING_COOKIE)?.value !== '0';
  const onboardingOpen = cookieJar.get(ONBOARDING_COOKIE)?.value !== '0';
  // The headline's A/B arm (#171), kept in a cookie once shown; the default while the test is paused.
  const headline = headlineArm(cookieJar.get(HEADLINE_COOKIE)?.value);
  const signedInGuess = mightBeSignedIn(cookieJar.getAll().map((c) => c.name));

  // Started here, awaited by the boundaries that show them: the lists by the count beside the tags and by the lists
  // themselves, the onboarding by the tutorial and the agent's box. Each is read once.
  const lists = readLists(h, sp, dashboard);
  const onboarding = dashboard ? readOnboarding(explored) : null;
  // A boundary that isn't rendered (the count, without a search) never awaits its read: not an unhandled rejection.
  lists.catch(() => {});
  onboarding?.catch(() => {});

  // Filter links keep the search and go back to the first page of every list;
  // a section's "more" link keeps the others' pages.
  const href = (patch: Record<string, string | undefined>) =>
    hrefWith(base, { status: h.statuses, q: h.typed, tag: h.tags, match: anyTag ? 'any' : undefined, sort }, patch, {
      status: ['open'],
      sort: defaultSort,
    });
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
        defaultValue={h.typed ?? ''}
        maxLength={SEARCH_MAX_LENGTH}
        aria-label="Search markets"
        placeholder="Search markets"
      />
      {/* What the filter bar set (#336) goes with a new search, so it keeps them. */}
      {h.tags.map((t) => (
        <input key={t} type="hidden" name="tag" value={t} />
      ))}
      {anyTag && <input type="hidden" name="match" value="any" />}
      {h.statuses.map((s) => (
        <input key={s} type="hidden" name="status" value={s} />
      ))}
      {sort && <input type="hidden" name="sort" value={sort} />}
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
          statuses={STATUSES.map((s) => ({
            label: s,
            href: href({ status: s }),
            current: h.statuses.length === 0 ? s === 'open' : h.statuses.includes(s),
          }))}
          active={h.statuses.length > 0 || sort !== undefined}
        />
      }
    </form>
  );

  // Until the viewer is read, the tutorial as most visitors see it: not finished, no agent yet.
  const onboardingGuess: Onboarding = {
    tutorial: explored ? 'agent' : 'start',
    signedIn: signedInGuess,
    example: undefined,
  };

  return (
    <main>
      {dashboard && onboarding ? (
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
            <div className="mb-6 px-11 text-center">
              <h1 className="font-serif text-[clamp(1.75rem,5vw,2.5rem)] leading-tight font-normal">
                {HEADLINES[headline].title}
              </h1>
              <p className="mt-1.5 text-[16px] text-subtle">{HEADLINES[headline].subtitle}</p>
              {HEADLINE_TEST_RUNNING && <HeadlineArmCookie arm={headline} />}
              <p className="mt-1 font-sans text-[13px] text-muted">
                <a href={REPOSITORY_URL} className="hover:underline">
                  Source on GitHub
                </a>{' '}
                ·{' '}
                <Link href="/about" className="hover:underline">
                  About
                </Link>
              </p>
              {/* Where traders are from (#239): read, so streamed in; nothing until it is. */}
              <Suspense fallback={null}>
                <Institutions />
              </Suspense>
            </div>
            {/* The four steps at once, with their built-in example; the most traded market takes its place when read. */}
            <Suspense fallback={<OnboardingStepsView onboarding={onboardingGuess} />}>
              <OnboardingSteps onboarding={onboarding} />
            </Suspense>
          </Collapsible>
          {/* Folded, the tutorial is gone but the agent's onboarding stays until the account has an agent (#262):
              shown only while the box above is closed, by CSS, so it follows the fold without a reload. */}
          <Suspense fallback={<AgentBoxView onboarding={onboardingGuess} />}>
            <AgentBox onboarding={onboarding} />
          </Suspense>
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

        <div
          className={cn(
            'mt-2 mb-4 flex flex-wrap items-baseline gap-x-4 gap-y-1.5 font-sans text-[13px] text-muted',
            // Without a search a wide screen has nothing here: the filter bar below has the tags.
            !q && 'hidden narrow:flex',
          )}
        >
          {q && (
            <Suspense fallback={<Bar className="h-4 w-56 self-center" />}>
              <ResultCount lists={lists} h={h} />
            </Suspense>
          )}
          {/* The most used tags, on a phone: the filter bar's Tag filter has them all, but the bar isn't there. */}
          <div className="hidden narrow:block">
            <Suspense fallback={<Bar className="h-5 w-64 self-center" />}>
              <Tags current={[...h.tags, ...(h.tagFilter ? [h.tagFilter] : [])]} />
            </Suspense>
          </div>
        </div>
        {/* Status and tag as filters, and the order (#336), in place of the tags above. On a phone the funnel beside
            Search has the sort and the status instead. */}
        <div className={cn('mb-4 narrow:hidden', q ? '-mt-2' : 'mt-2')}>
          <Suspense fallback={<Bar className="h-8 w-72" />}>
            <HomeBar h={h} />
          </Suspense>
        </div>
      </>

      {/* Keyed by the search, so a new one shows the placeholder again; not by `shown`, so scrolling on never does. */}
      <Suspense key={`${status}|${q ?? ''}|${sort ?? ''}`} fallback={<ListSkeleton />}>
        <ListSections
          lists={lists}
          h={h}
          open={{ positions: positionsOpen, following: followingOpen }}
          pageHref={pageHref}
          moreHref={(n) => href({ ...cursors, shown: String(n) })}
        />
      </Suspense>
    </main>
  );
}

/**
 * The filter bar of the list (#336): the status and the tag as filters, each a chip once set, and "Order by" with the
 * orders the list has (#28). Its tags are read, so it streams in behind a placeholder of its size. The search words
 * stay in the address (`keep`); the page's own `shown` and cursors don't, so a new filter starts at the first page.
 *
 * Once tags are chosen as "and", the Tag list has only the tags that can still be chosen with them, each counted
 * under the list's own filter (`homeTagOptions`). The options follow the address, which the page reads again on every
 * click, so a click gets the bar's answer in the same render as the list's.
 */
async function HomeBar({ h }: { h: HomeQuery }) {
  const tagChoices = await homeTagOptions(h, TAGS_ALL);
  const fields: FilterField[] = [
    {
      kind: 'choice',
      key: 'status',
      label: 'Status',
      // None is the page's own, open. Several are "or": the markets in any of them. "All" goes with no other.
      values: h.statuses,
      defaultValues: ['open'],
      combine: { value: 'or' },
      exclusive: ['all'],
      options: STATUSES.map((s) => ({ value: s, label: STATUS_LABELS[s] })),
    },
    {
      kind: 'choice',
      key: 'tag',
      label: 'Tag',
      values: h.tags,
      // Several tags are "and" until the viewer asks for any of them.
      combine: { value: h.match, key: 'match' },
      // With tags chosen as "and" the options and counts are under the filter, so they follow every click (#336).
      refines: true,
      options: tagChoices,
    },
  ];
  // The suggestions are among the options, so with tags chosen as "and" they are only tags that can still be chosen.
  const suggested = suggestedTags(tagChoices.map((o) => ({ tag: o.value })));
  return (
    <FilterBar
      path="/"
      label="Filter and order the markets"
      fields={fields}
      suggested={{ key: 'tag', values: suggested }}
      keep={h.typed ? { q: h.typed } : {}}
      order={{
        sortKey: 'sort',
        value: h.sort ?? h.defaultSort,
        defaultValue: h.defaultSort,
        options: [h.defaultSort, ...h.sorts].map((s) => ({ value: s, label: SORT_LABELS[s], title: SORT_TITLES[s] })),
      }}
    />
  );
}

/** The four steps of "How it works", once the tutorial's state is known. */
/** The tutorial once the viewer is read; `OnboardingStepsView` is the same, synchronously, for the placeholder. */
async function OnboardingSteps({ onboarding }: { onboarding: Promise<Onboarding> }) {
  return <OnboardingStepsView onboarding={await onboarding} />;
}

function OnboardingStepsView({ onboarding: { tutorial, example, signedIn } }: { onboarding: Onboarding }) {
  return tutorial ? <OnboardingStrip example={example} signedIn={signedIn} /> : null;
}

/** Under the folded "How it works": onboarding an AI agent, until the account has one. */
async function AgentBox({ onboarding }: { onboarding: Promise<Onboarding> }) {
  return <AgentBoxView onboarding={await onboarding} />;
}

function AgentBoxView({ onboarding: { tutorial, example, signedIn } }: { onboarding: Onboarding }) {
  if (!tutorial) return null;
  return (
    <div className="-mt-4 mb-6 flex flex-wrap items-center justify-between gap-3 border border-rule bg-card px-4 py-3 peer-open:hidden">
      <div>
        <h2 className="font-serif text-[17px] leading-snug font-normal text-ink">Let your agent trade</h2>
        <p className="mt-0.5 text-[14px] leading-snug text-subtle">
          {signedIn
            ? 'Paste one prompt into your AI agent and it trades for you.'
            : 'Paste one prompt into your AI agent: it signs you in and trades for you.'}
        </p>
      </div>
      <GettingStarted example={example} signedIn={signedIn} agentOnly button />
    </div>
  );
}

/** "12 results for “…”" beside the tags, while searching. */
async function ResultCount({ lists, h }: { lists: Promise<Lists>; h: HomeQuery }) {
  const { all } = await lists;
  return (
    <span>
      {all.semantic ? 'Top matches: ' : all.candidateCount !== undefined ? 'Top keyword matches: ' : ''}
      {all.total.toLocaleString('en')} {all.total === 1 ? 'result' : 'results'}
      {h.typed || h.tags.length > 0 ? ' for' : ''}
      {h.typed ? <> “{h.typed}”</> : ''}
      {h.tags.length > 0 ? (
        <>
          {' '}
          {h.tags.length === 1 ? 'tag' : 'tags'} “{joinWords(h.tags, h.match)}”
        </>
      ) : (
        ''
      )}
      {/* Several statuses are in the search, so the list has none of its own: say them. */}
      {h.statuses.length > 1
        ? `, ${joinWords(
            h.statuses.map((s) => s.toLowerCase()),
            'or',
          )}`
        : h.statusFilter !== 'all' && `, ${h.statusFilter}`}
      .
    </span>
  );
}

/** The tags suggested on their own (beside "Filter by", or above the list on a phone): the pinned ones some problem has, then the most used. */
function suggestedTags(tags: { tag: string }[]): string[] {
  const pinned = TAGS_PINNED.filter((p) => tags.some((t) => t.tag === p));
  return [
    ...pinned,
    ...tags
      .map((t) => t.tag)
      .filter((t) => !pinned.includes(t))
      .slice(0, TAGS_SHOWN),
  ];
}

/** The suggested tags, and "more". */
async function Tags({ current }: { current: string[] }) {
  // All of them, so a pinned tag outside the most used is found; "more" lists the most used.
  const all = await listTags({ limit: TAGS_ALL });
  if (all.length === 0) return null;
  const tags = all.slice(0, TAGS_MORE);
  return (
    <nav aria-label="Tags" className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1.5 text-xs">
      <span className="mr-0.5">Tags:</span>
      {suggestedTags(all).map((tag) => (
        <TagLink key={tag} tag={tag} current={current.includes(tag)} count={all.find((t) => t.tag === tag)?.problems} />
      ))}
      {all.length > TAGS_SHOWN && <MoreTags tags={tags} current={current} />}
    </nav>
  );
}

/** "My positions", "Following", then every other market, scrolling on. */
async function ListSections({
  lists,
  h,
  open,
  pageHref,
  moreHref,
}: {
  lists: Promise<Lists>;
  h: HomeQuery;
  open: { positions: boolean; following: boolean };
  pageHref: (key: 'hcursor' | 'fcursor', anchor: string) => (cursor: string | undefined) => string;
  /** The page with this many markets in the main list: the next page without JavaScript. */
  moreHref: (shown: number) => string;
}) {
  const { held, followed, all, cards, holdings, pnl, shown } = await lists;
  const { q, status } = h;
  return (
    <>
      {held && held.total > 0 && (
        <Collapsible
          id="positions"
          cookie={POSITIONS_COOKIE}
          open={open.positions}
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
          open={open.following}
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
          {/* The rows read here, then each next page appended in the browser by "Load more" (#243, #330): only the
              new rows are read, never the ones already shown. */}
          <ScrollingList
            ids={all.items.map((m) => m.id)}
            query={moreQuery(h)}
            next={shown < SHOWN_MAX ? all.nextCursor : null}
            shown={all.items.length}
            max={SHOWN_MAX}
            moreHref={moreHref(shown + PAGE)}
          >
            {marketRows(all.items, cards)}
          </ScrollingList>
        </section>
      )}
    </>
  );
}

/** The query string `/markets/more` reads the main list's next page with: its search, status and sort. */
function moreQuery(h: HomeQuery): string {
  const params = new URLSearchParams();
  if (h.q) params.set('q', h.q);
  if (h.status !== 'open') params.set('status', h.status);
  if (h.sort) params.set('sort', h.sort);
  return params.toString();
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
function MoreTags({ tags, current }: { tags: { tag: string; problems: number }[]; current: string[] }) {
  return (
    // Opens at once on hover, as well as on a click (#78).
    <HoverPopover
      asChild
      align="start"
      className="w-[min(520px,calc(100vw-32px))]"
      trigger={
        <Button
          type="button"
          variant="link"
          className="ml-0.5 text-xs max-sm:-mx-2 max-sm:-my-3 max-sm:px-2 max-sm:py-3"
        >
          more
        </Button>
      }
    >
      <p className="mb-2 font-sans text-xs text-muted">
        {tags.length === TAGS_MORE ? `The ${TAGS_MORE} most used tags` : 'Every tag'}, most used first
      </p>
      <ScrollArea axis="y" scrollClassName="flex max-h-[60vh] flex-wrap gap-1.5 font-sans text-xs">
        {tags.map((t) => (
          <TagLink key={t.tag} tag={t.tag} current={current.includes(t.tag)} count={t.problems} />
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
        <Button asChild variant="quiet" className="max-sm:py-3">
          <Link href={href(undefined)}>← first page</Link>
        </Button>
      )}
      {next && (
        <Button asChild variant="quiet" className="max-sm:py-3">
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
  // Two columns of wide cards (issue #77); one on a phone.
  return <ul className="grid gap-3 md:grid-cols-2">{marketRows(items, cards, holdings, pnl)}</ul>;
}

/** A list's rows: each problem's card, with its badges and the viewer's holdings on it. */
function marketRows(
  items: MarketView[],
  cards: Map<string, CardJson>,
  holdings?: Map<string, HeldShares[]>,
  pnl?: Map<string, { change: bigint; basis: bigint }>,
) {
  return items.map((m) => {
    const card = cards.get(m.id);
    const held = holdings?.get(m.problem.id);
    return (
      card && (
        <li key={m.id} className="[&>article]:h-full">
          <ProblemCard card={card} size="wide">
            {(m.creatorBanned || m.challenge.creatorBanned) && <CreatorBanned />}
            {held && held.length > 0 && <Holdings m={m} held={held} pnl={pnl} />}
          </ProblemCard>
        </li>
      )
    );
  });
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

/** The strip under the headline: the institutions traders are from, the ranking's boards (#239). */
async function Institutions() {
  const institutions = await rankedInstitutions();
  return <InstitutionStrip names={institutions.map((i) => i.name)} />;
}
