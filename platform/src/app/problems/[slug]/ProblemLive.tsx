'use client';

import { NativeSelect } from '@/components/ui';

import { SolvedMark } from './SolvedMark';
import { isPending, MY_SUBMISSIONS_SHOWN, type SubmissionJson } from '@/lib/submissions';
import { MySubmissions } from '@/components/MySubmissions';
import { Plus, UserRound } from 'lucide-react';
import Link from 'next/link';
import { HoverCard, ToggleGroup } from 'radix-ui';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccountHandle } from '@/components/AccountHandle';
import { ProblemCard, VerifierLabelScope } from '@/components/cards/Cards';
import { CommentEntryDetails } from '@/components/LinkLists';
import type { CommentEntryJson } from '@/components/market-types';
import { PredictionPlot } from '@/components/cards/PredictionPlot';
import { VerifierCard } from '@/components/cards/VerifierMark';
import { Markdown } from '@/components/Markdown';
import { PositionsTable } from '@/components/PositionsTable';
import { PriceChart } from '@/components/PriceChart';
import { axisStart } from '@/lib/chart-measure';
import { RangeBrush } from '@/components/RangeBrush';
import { ShareDialog } from '@/components/ShareDialog';
import { shortId } from '@/lib/problem-numbers';
import { track } from '@/lib/track';
import {
  dueDateHistory,
  pickedMarket,
  yesOf as fillYes,
  type FillJson,
  type MarketJson,
  type PositionJson,
  type ProblemJson,
} from '@/components/market-types';
import {
  Badge,
  Button,
  Clamp,
  cn,
  Dialog,
  DialogContent,
  DialogTitle,
  EmptyState,
  HoverPopover,
  PhoneSheet,
  SectionHeading,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  ScrollArea,
  Tip,
} from '@/components/ui';
import { cardVerifier, type CardJson } from '@/lib/cards';
import { forecast, forecastGroups, forecastLabel, forecastPair } from '@/lib/forecast';
import { weightOf } from '@/lib/maker-ui';
import { shownYes } from '@/lib/reference-price';
import { clock, day, money, pct } from '@/lib/format';
import { marketColor } from '@/lib/market-colors';
import { commentPath, createPath, problemPath, submitPath } from '@/lib/paths';
import type { MarketStatement as StatementJson } from '@/lib/statement';
import { AgentWorkButton } from './AgentWorkButton';
import { FollowButton } from './FollowButton';
import { ProblemTags } from './ProblemTags';
import type { LinksJson } from './Links';
import { Comments, type CommentListJson, type CommentThreadJson } from './Comments';
import { challengeExplorerPath } from '@/lib/source-view';
import { SourceNotStored, Statement, VerifierRules } from './Statement';
import { TapeTable, type TapeFill } from './TapeTable';
import { Holders, ProblemHolders } from './Holders';
import { CONTRACTS_EMAIL } from './MarketContract';
import { MarketDetails, marketDetails } from './MarketDetails';
import { resubmitNote } from '@/lib/submission-summary';
import { MarketAdmin } from './MarketAdmin';
import { BookAdmin } from './BookAdmin';
import { BookDepth } from './BookDepth';
import { marketHasBook } from '@/lib/book-view';
import { Prize } from './Prize';
import { TradeBox } from './TradeBox';
import { TimelineTicketWidget } from './TimelineTicketWidget';
import { TradingWidget } from './TradingWidget';
import { TitleText } from '@/components/TitleText';
import { OpenOrders } from '@/components/OpenOrders';
import { hasBook } from '@/lib/orders-ui';
import { plainTitle } from '@/lib/title-math';

export interface Initial {
  problem: ProblemJson;
  /** Every fill of every market, oldest first, by market id. */
  fills: Record<string, FillJson[]>;
  /** The Lean statement of each challenge the markets are on, by challenge id, when it could be fetched. */
  statements: Record<string, StatementJson>;
  /** The market the trade box opens on, by slug (`?market=`), if one was asked for. */
  selected: string | null;
  /** The stages the trade box opens with (`?stake=`, unchecked until `lib/carry-stake.ts` reads it): issue #92. */
  stake: string | null;
  /** The discussion's first page. */
  comments: CommentListJson;
  /** The comment a link opened the page on (`?comment=`), with its thread; issue #37. */
  linked: CommentThreadJson | null;
  /** How the problem links to others, and where else it is discussed. */
  links: LinksJson;
  /** The problems it links to or is linked from, as challenge cards (issue #77). */
  related: CardJson[];
  /** The first proof that passed, when it is solved (#78). */
  solution: SubmissionJson | null;
  viewer: {
    signedIn: boolean;
    handle: string | null;
    balanceMicro: string | null;
    following: boolean;
    positions: PositionJson[];
    /** May change the problem's tags: its creator, or an admin. */
    canTag: boolean;
    /** Their own submissions on it, newest first (#78). */
    submissions: SubmissionJson[];
    /** Sees the admin's controls: pause, resume and void a market (issue #16), remove a comment (#314). The API checks again. */
    isAdmin: boolean;
    /** Wants the pro layout (#211): the trading widget under the charts and the trades in their tabs, as before #171. */
    proLayout: boolean;
  };
}

/** Fills shown in Activity (or the pro layout's Trades tab), and how many more each "Show older trades" adds. */
const TAPE_SHOWN = 30;

/** The anchor of the viewer's own submissions on the page (#78). */
const MY_SUBMISSIONS = 'your-submissions';
const DAY = 86_400_000;

async function json<T>(url: string, credentials: RequestCredentials = 'omit'): Promise<T> {
  const res = await fetch(url, { credentials });
  if (!res.ok) throw new Error(`request failed (${res.status})`);
  return res.json() as Promise<T>;
}

/** Every fill of a market, oldest first, page by page. */
async function allFills(marketId: string): Promise<FillJson[]> {
  const out: FillJson[] = [];
  let after: string | null = null;
  do {
    const page: { items: FillJson[]; nextCursor: string | null } = await json(
      `/api/v1/markets/${marketId}/orders?limit=500${after ? `&after=${encodeURIComponent(after)}` : ''}`,
    );
    out.push(...page.items);
    after = page.nextCursor;
  } while (after);
  return out;
}

/** Calls `fn` every `ms` while the tab is visible; `ms` 0 stops. */
function usePoll(fn: () => void, ms: number) {
  useEffect(() => {
    if (!ms) return;
    const t = setInterval(() => document.visibilityState === 'visible' && fn(), ms);
    return () => clearInterval(t);
  }, [fn, ms]);
}

/**
 * The market the page describes when none is picked (its verifier, its Lean
 * statement): the next to close that is still open, else the last one.
 */
function leadMarket(markets: MarketJson[]): MarketJson | undefined {
  return markets.find((m) => m.status === 'open') ?? markets[markets.length - 1];
}

/** The YES price the page shows for a market: its reference price when it has one (issue #219), else its maker's. */
function yesOf(m: MarketJson): number {
  return shownYes(m.outcomes.find((o) => o.label === 'yes')?.price ?? 0.5, m.reference);
}

/** A market's YES price at `at` from its fills: the last fill's at or before it, else the price it opened at. */
export function yesAt(fills: FillJson[], at: number): number | null {
  if (fills.length === 0) return null;
  const before = fills.findLast((f) => Date.parse(f.createdAt) <= at);
  return before ? fillYes(before, true) : fillYes(fills[0], false);
}

/**
 * A problem's page (issue #77's mockup), kept live by polling the public
 * API: its title with share, follow and trader counts and "Submit proof"; its
 * tags, creator and verifier card; the description, marked untrusted, and the
 * Lean statement; the markets' history, prediction and trades in tabs beside
 * "Solved by …?", where hovering a market brings it forward everywhere and a
 * click picks it for trading; the trade box; related problems; the
 * discussion.
 */
export function ProblemLive({ initial }: { initial: Initial }) {
  const problemId = initial.problem.id;
  const [problem, setProblem] = useState(initial.problem);
  const [fills, setFills] = useState(initial.fills);
  const [viewer, setViewer] = useState(initial.viewer);
  // None picked unless the address names one (`?market=`).
  const [selectedId, setSelectedId] = useState<string | null>(
    () => initial.problem.markets.find((m) => m.slug === initial.selected)?.id ?? null,
  );
  // The market under the pointer, anywhere on the page.
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  // The Prediction tab's zoom, which the trading widget's timeline follows (#77).
  const [ahead, setAhead] = useState<[number, number] | null>(null);
  // Bumped after the viewer trades, so the discussion re-reads their stake.
  const [version, setVersion] = useState(0);
  // The timeline estimator, in a dialog opened from the trade box (#171).
  const [timeline, setTimeline] = useState(false);
  // Which tab opened it: the Limit tab's turns beliefs into limit orders (#219).
  const [timelineKind, setTimelineKind] = useState<'market' | 'limit'>('market');
  const now = useMountedNow(initial.problem.markets);
  const filled = useCallback(() => setVersion((v) => v + 1), []);
  // Markets whose final tape is loaded: resolved ones never trade again.
  const final = useRef(new Set(initial.problem.markets.filter((m) => ended(m)).map((m) => m.id)));
  // A proof of theirs waits for a verdict: the poll reads their submissions too, for the step its run is at (#301).
  const waiting = useRef(initial.viewer.submissions.some((s) => isPending(s.status)));

  const refresh = useCallback(async () => {
    try {
      const p = await json<ProblemJson>(`/api/v1/problems/${problemId}`);
      const live = p.markets.filter((m) => !final.current.has(m.id));
      const tapes = await Promise.all(live.map((m) => allFills(m.id)));
      for (const m of live) if (ended(m)) final.current.add(m.id);
      setProblem(p);
      setFills((f) => ({ ...f, ...Object.fromEntries(live.map((m, i) => [m.id, tapes[i]])) }));
      if (initial.viewer.signedIn) {
        const ids = new Set(p.markets.map((m) => m.id));
        const [me, pos, mine] = await Promise.all([
          json<{ balanceMicro: string }>('/api/v1/me', 'same-origin'),
          json<{ items: PositionJson[] }>('/api/v1/me/positions', 'same-origin'),
          waiting.current
            ? json<{ items: SubmissionJson[] }>(
                `/api/v1/me/submissions?problemId=${problemId}&limit=${MY_SUBMISSIONS_SHOWN}`,
                'same-origin',
              )
            : null,
        ]);
        if (mine) waiting.current = mine.items.some((s) => isPending(s.status));
        setViewer((v) => ({
          ...v,
          balanceMicro: me.balanceMicro,
          positions: pos.items.filter((x) => ids.has(x.marketId)),
          ...(mine && { submissions: mine.items }),
        }));
      }
    } catch {
      // A failed poll keeps the last board; the next one tries again.
    }
  }, [problemId, initial.viewer.signedIn]);

  const markets = problem.markets;
  // Prize money someone else offers for it (lefttosolve.com/prizes), by its challenges' statements.
  const prize = problem.prize ?? null;
  const picked = pickedMarket(markets, selectedId);
  const market = picked ?? leadMarket(markets);
  const live = markets.some((m) => !ended(m));
  const traded = markets.some((m) => m.orderCount > 0);
  usePoll(refresh, live ? (traded ? 5_000 : 15_000) : 0);

  // Picking a market puts it in the address, so the page can be shared or reloaded on it.
  const select = useCallback(
    (id: string | null) => {
      setSelectedId(id);
      const url = new URL(window.location.href);
      const found = markets.find((m) => m.id === id);
      if (found) {
        track('market_picked');
        url.searchParams.set('market', found.slug);
      } else url.searchParams.delete('market');
      window.history.replaceState(null, '', url);
    },
    [markets],
  );

  const onFilled = useCallback(() => {
    void refresh();
    filled();
  }, [refresh, filled]);

  if (!market) {
    return (
      <h1 className="mt-2 text-[30px] leading-tight font-normal">
        <TitleText title={problem.title} />
      </h1>
    );
  }

  const statement = initial.statements[market.challenge.id] ?? null;
  const several = markets.length > 1;
  const colorOf = (id: string) =>
    marketColor(
      Math.max(
        0,
        markets.findIndex((m) => m.id === id),
      ),
    );
  const focusId = hoveredId ?? picked?.id ?? null;
  // In the markets' order, the soonest due first.
  const order = new Map(markets.map((m, i) => [m.id, i]));
  const held = viewer.positions
    .filter((p) => BigInt(p.sharesMicro) > 0n)
    .sort((a, b) => (order.get(a.marketId) ?? 0) - (order.get(b.marketId) ?? 0));
  const anyOpen = markets.some((m) => m.status === 'open');
  // The trade box's market: the one picked, or the first open one (#171).
  const openMarkets = markets.filter((m) => m.status === 'open' && !m.pause);
  const tradeMarket = (picked && openMarkets.find((m) => m.id === picked.id)) ?? openMarkets[0] ?? null;
  // A proof of theirs still waiting for a verdict: the header's button goes to it (#78).
  const pending = viewer.submissions.some((s) => isPending(s.status));
  // The pro layout (#211): the page as it was before #171, the trading widget inline.
  const pro = viewer.proLayout;
  // The tape belongs with the pro charts, or beside the discussion in the default layout.
  const activity = (
    <Activity
      markets={markets}
      fills={fills}
      colorOf={colorOf}
      focusId={focusId}
      pickedId={picked?.id ?? null}
      onHover={setHoveredId}
      onPick={(id) => select(id === picked?.id && several ? null : id)}
      inTab={pro}
    />
  );
  const book =
    markets.some(marketHasBook) &&
    (tradeMarket && (!picked || picked.id === tradeMarket.id) && marketHasBook(tradeMarket) ? (
      <BookDepth key={tradeMarket.id} market={tradeMarket} tick={problem} inTab />
    ) : (
      <EmptyState>This market has no open order book.</EmptyState>
    ));
  // The viewer's own open orders on this problem's book markets: a section right under the charts, not a tab (#219).
  const openOrders =
    viewer.signedIn && markets.some(hasBook) ? (
      <div className="mt-8">
        <OpenOrders
          marketIds={markets.filter(hasBook).map((m) => m.id)}
          version={version}
          onChanged={onFilled}
          naming={several ? 'market' : null}
        />
      </div>
    ) : null;
  const solvedBy = several ? (
    <SolvedBy
      markets={markets}
      fills={fills}
      now={now}
      colorOf={colorOf}
      focusId={focusId}
      pickedId={picked?.id ?? null}
      onHover={setHoveredId}
      onPick={(id) => select(id === picked?.id ? null : id)}
    />
  ) : null;
  const timelineMarkets = markets.filter((m) => forecastPair(m) === forecastPair(market));
  const tradeBox = tradeMarket && (
    <TradeBox
      market={tradeMarket}
      markets={openMarkets}
      onPick={(id) => select(id)}
      signedIn={viewer.signedIn}
      positions={viewer.positions}
      onFilled={onFilled}
      onTimeline={
        !pro && timelineMarkets.filter((m) => m.status === 'open').length > 1
          ? (kind = 'market') => {
              setTimelineKind(kind);
              setTimeline(true);
            }
          : undefined
      }
      problemTitle={problem.title}
      shareUrl={problem.shareUrl}
      shareImage={{
        path: `/problems/${problem.number}/image`,
        fileName: `qedmarket-${shortId(problem.number)}`,
      }}
    />
  );
  const tradingWidget = (
    <TradingWidget
      markets={timelineMarkets}
      colorOf={colorOf}
      pickedId={picked?.id ?? null}
      focusId={focusId}
      onPick={(id) => select(id)}
      onHover={setHoveredId}
      signedIn={viewer.signedIn}
      positions={viewer.positions}
      onFilled={onFilled}
      now={now}
      range={ahead}
      carried={initial.stake}
      mode={timeline ? timelineKind : 'market'}
    />
  );
  const createHref = `${createPath}?problem=${problem.number}`;

  return (
    <>
      {/* Header: the title, what people do with it, and the one main action. */}
      <div className="mt-1 flex flex-wrap items-start gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-[420px]">
          <div className="font-mono text-[13px] text-muted">
            <Tip content={`Write ${shortId(problem.number)} in a comment to link here`}>
              <span tabIndex={0} className="underline decoration-dotted underline-offset-2">
                {shortId(problem.number)}
              </span>
            </Tip>
            {several && ` · ${markets.length} markets`}
            {/* Whoever opened one of its markets or made its challenge is banned (issue #80). */}
            {markets.some((m) => m.creatorBanned || m.challenge.creatorBanned) && (
              <Badge tone="down" className="ml-2">
                creator banned
              </Badge>
            )}
          </div>
          <h1 className="mt-1 text-[32px] leading-[1.15] font-normal max-sm:text-[26px]">
            <TitleText title={problem.title} />
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2 pt-6 max-sm:pt-0">
          <ShareDialog
            url={problem.shareUrl}
            text={plainTitle(problem.question)}
            title="Share this problem"
            boxed
            extras={{
              imagePath: `/problems/${problem.number}/image`,
              embedPath: `/embed/problems/${problem.number}`,
              markets: markets.map((m) => ({ date: m.dueAt.slice(0, 10), label: m.label })),
              title: plainTitle(problem.question),
              fileName: `qedmarket-${shortId(problem.number)}`,
            }}
          />
          <FollowButton
            problemId={problemId}
            initial={initial.viewer.following}
            signedIn={viewer.signedIn}
            count={problem.followerCount}
          />
          {/* A prompt for the viewer's AI agent to work on this problem (#367). */}
          <AgentWorkButton number={problem.number} open={anyOpen} signedIn={viewer.signedIn} />
          {/* Only once more than ten have traded: a small count says little and looks empty. */}
          {problem.traderCount > 10 && (
            <Tip content={`${problem.traderCount} traders have traded on it`}>
              <span tabIndex={0} className="inline-flex items-center gap-1 px-1 font-mono text-[13px] text-subtle">
                <UserRound aria-hidden="true" strokeWidth={1.5} className="size-4" />
                {problem.traderCount}
              </span>
            </Tip>
          )}
        </div>
        <div className="pt-6 max-sm:pt-0">
          {/* Solved, the proof takes the main action's place (#78): nothing is left to prove. */}
          {initial.solution ? (
            <SolvedMark
              proof={initial.solution}
              verifier={markets.find((m) => m.verifier.id === initial.solution!.verifierId)?.verifier ?? null}
              submissions={submitPath(problem)}
            />
          ) : (
            <Button asChild variant="outline" size="md" className="font-serif text-[15px] whitespace-nowrap">
              {/* With a proof of theirs waiting for a verdict, it goes to that first (#78). */}
              {pending ? (
                <a
                  href={`#${MY_SUBMISSIONS}`}
                  onClick={(e) => {
                    const to = document.getElementById(MY_SUBMISSIONS);
                    if (!to) return;
                    e.preventDefault();
                    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                    to.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' });
                    history.replaceState(null, '', `#${MY_SUBMISSIONS}`);
                  }}
                >
                  Submission pending ↓
                </a>
              ) : (
                <Link href={submitPath(problem)}>{anyOpen ? 'Submit proof' : 'Proof submissions'}</Link>
              )}
            </Button>
          )}
        </div>
      </div>

      <div
        className={cn(
          'mt-2 grid gap-x-10',
          pro ? 'lg:grid-cols-[minmax(0,1fr)_260px]' : 'lg:grid-cols-[minmax(0,1fr)_340px]',
        )}
      >
        <div className="min-w-0">
          <ProblemTags
            problemId={problemId}
            tags={problem.tags}
            canEdit={viewer.canTag}
            onSaved={(tags) => setProblem((p) => ({ ...p, tags }))}
          />
          {problem.description && (
            <section className="mt-5" aria-labelledby="description">
              <div className="mb-1.5 flex items-center gap-2">
                <h2 id="description" className="font-sans text-sm text-muted">
                  Description
                </h2>
                <Untrusted />
              </div>
              <Clamp>
                <Markdown className="max-w-[75ch] text-[15px] leading-[1.6]">{problem.description}</Markdown>
              </Clamp>
            </section>
          )}
          {statement ? (
            <Statement
              statement={statement}
              original={market.challenge.sourceUrl}
              fileHref={(path) => challengeExplorerPath(problem, markets, market.challenge.id, path)}
            />
          ) : (
            (market.challenge.locator.git || Object.keys(market.challenge.locator.params).length > 0) && (
              <SourceNotStored
                params={market.challenge.locator.params}
                sourceUrl={market.challenge.sourceUrl}
                generic={!!market.verifier.challengePresentation || !market.challenge.locator.git}
                snapshotHref={market.challenge.sources?.page}
              />
            )
          )}
          <VerifierRules presentation={market.verifier.challengePresentation} />
          {!pro && (
            <>
              <DataSection
                markets={markets}
                fills={fills}
                colorOf={colorOf}
                focusId={focusId}
                onHover={setHoveredId}
                onPick={(id) => select(id === picked?.id ? null : id)}
                ahead={ahead}
                onAhead={setAhead}
              />
              {openOrders}
              {/* A phone reads: charts, open orders, who solved it, then the book (#333). From 640 px it is in the side column. */}
              {solvedBy && <div className="mt-8 sm:hidden">{solvedBy}</div>}
              {tradeMarket && marketHasBook(tradeMarket) && <BookDepth market={tradeMarket} tick={problem} />}
            </>
          )}
        </div>
        {pro ? (
          // The pro layout's side column: the details only; the charts and the widget span the page below.
          <aside className="flex flex-col gap-4 max-lg:mt-6 max-lg:flex-row max-lg:flex-wrap lg:pt-1">
            {prize && <Prize prize={prize} className="max-lg:min-w-60 max-lg:flex-1" />}
            <div className="max-lg:min-w-60 max-lg:flex-1">
              <Meta problem={problem} />
            </div>
            <div className="border border-rule bg-card px-3.5 py-3 max-lg:min-w-60 max-lg:flex-1">
              <VerifierCard verifier={cardVerifier(market.verifier)} />
            </div>
          </aside>
        ) : (
          <aside className="max-lg:mt-8">
            {/* The trade box stays in view beside the description, charts and statement (#171). */}
            <div className="flex flex-col gap-5 lg:sticky lg:top-4">
              {prize && <Prize prize={prize} />}
              {/* On a phone it is drawn above the book, in the main column (#333). */}
              {solvedBy && <div className="max-sm:hidden">{solvedBy}</div>}
              {tradeMarket && (
                <PhoneSheet
                  title="Trade"
                  action="Trade"
                  bar={
                    <>
                      {several && <span className="block font-sans text-xs text-muted">{tradeMarket.label}</span>}
                      Yes {pct(yesOf(tradeMarket))} · No {pct(1 - yesOf(tradeMarket))}
                    </>
                  }
                >
                  {tradeBox}
                </PhoneSheet>
              )}
              {viewer.isAdmin && picked && <MarketAdmin market={picked} onDone={onFilled} />}
              {viewer.isAdmin && market && (
                <BookAdmin key={(picked ?? market).id} market={picked ?? market} onDone={onFilled} />
              )}
              <div className="flex justify-end">
                <Button asChild variant="quiet" size="text" className="font-sans text-[13px] max-sm:py-3">
                  <Link href={createHref} title="Open a new market on this problem, with a new due date">
                    + Open a market with another due date
                  </Link>
                </Button>
              </div>
            </div>
          </aside>
        )}
      </div>

      {!pro && (
        // After the "Solved by" blocks (the side column, or below the charts on a phone), not right under the charts: the
        // depth view sits there. Not under the trade box either, which stays in view and would ride over it (#171).
        <div className="mt-6 flex flex-wrap items-start gap-x-8 gap-y-2">
          <div className="min-w-52 flex-1">
            <Meta problem={problem} compact />
          </div>
          <div className="min-w-52 flex-1 border border-rule bg-card px-3 py-1.5">
            <VerifierCard verifier={cardVerifier(market.verifier)} compact />
          </div>
        </div>
      )}

      {markets.map((m) => (
        <AdminNotice key={m.id} market={m} several={several} />
      ))}

      {pro ? (
        <>
          <DataSection
            markets={markets}
            fills={fills}
            colorOf={colorOf}
            focusId={focusId}
            onHover={setHoveredId}
            onPick={(id) => select(id === picked?.id && several ? null : id)}
            ahead={ahead}
            onAhead={setAhead}
            trades={activity}
            book={book}
            holders={
              <ProblemHolders
                markets={markets}
                picked={picked}
                colorOf={colorOf}
                focusId={focusId}
                onHover={setHoveredId}
                onClear={() => select(null)}
              />
            }
            aside={
              <>
                <SolvedBy
                  markets={markets}
                  fills={fills}
                  now={now}
                  colorOf={colorOf}
                  focusId={focusId}
                  pickedId={picked?.id ?? null}
                  onHover={setHoveredId}
                  onPick={(id) => select(id === picked?.id && several ? null : id)}
                />
                <div className="mt-5 flex justify-end">
                  <Button asChild variant="subtle" size="md">
                    <Link href={createHref} title="Open a new market on this problem, with a new due date">
                      <Plus
                        aria-hidden="true"
                        strokeWidth={1.75}
                        className="mr-1 inline-block size-3.5 -translate-y-px"
                      />
                      Open
                    </Link>
                  </Button>
                </div>
              </>
            }
          />
          {openOrders}
          <div className="mt-8">
            <TimelineTicketWidget
              markets={timelineMarkets}
              colorOf={colorOf}
              pickedId={picked?.id ?? null}
              focusId={focusId}
              onPick={select}
              onHover={setHoveredId}
              signedIn={viewer.signedIn}
              onFilled={onFilled}
              now={now}
              range={ahead}
              bookMarketId={tradeMarket?.id}
              revision={version}
            />
            {viewer.isAdmin && picked && <MarketAdmin market={picked} onDone={onFilled} />}
            {viewer.isAdmin && market && (
              <BookAdmin key={(picked ?? market).id} market={picked ?? market} onDone={onFilled} />
            )}
          </div>
        </>
      ) : (
        <Dialog open={timeline} onOpenChange={setTimeline}>
          <DialogContent className="w-[min(1000px,calc(100vw-32px))]">
            <DialogTitle className="mb-1 font-serif text-xl font-normal">Estimate the timeline</DialogTitle>
            <p className="mb-4 font-sans text-sm text-muted">
              {timelineKind === 'limit'
                ? 'Drag each due date’s dot to how likely you think a proof is by then; each becomes a limit order at that price, listed here.'
                : 'Drag each due date’s dot to how likely you think a proof is by then; the trades to get there are staged on the right.'}
            </p>
            {tradingWidget}
          </DialogContent>
        </Dialog>
      )}

      {held.length > 0 && (
        <section aria-label="Your positions" className="mt-8">
          <SectionHeading className="mb-3">Your positions</SectionHeading>
          <PositionsTable positions={held} onFilled={onFilled} />
        </section>
      )}

      {/* The viewer's own proofs, to follow one while it waits for a verdict (#78); only once they have one. */}
      {viewer.submissions.length > 0 && (
        <section id={MY_SUBMISSIONS} aria-label="Your submissions" className="mt-8 scroll-mt-20">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-3">
            <SectionHeading className="mb-0">Your submissions</SectionHeading>
            {!initial.solution && anyOpen && (
              <Button asChild variant="outline" size="sm">
                <Link href={submitPath(problem)}>Submit another proof</Link>
              </Button>
            )}
          </div>
          <MySubmissions items={viewer.submissions} />
        </section>
      )}

      <Related cards={initial.related} />
      <MentionedIn comments={initial.links.mentionedIn} />

      <Comments
        problemId={problemId}
        initial={initial.comments}
        linked={initial.linked}
        viewer={{ signedIn: viewer.signedIn, handle: viewer.handle, isAdmin: viewer.isAdmin }}
        version={version}
        activity={pro ? undefined : activity}
        holders={pro ? undefined : <Holders market={market} several={several} />}
      />
      {/* Room for the trade bar fixed at the bottom of a phone's screen (#333), so it never covers the last line. */}
      {!pro && tradeMarket && <div aria-hidden="true" className="h-16 sm:hidden" />}
    </>
  );
}

/** "untrusted", red: hovering it explains, and links the common pitfalls. */
function Untrusted() {
  return (
    <HoverPopover
      triggerClassName="leading-none"
      trigger={<Badge className="border-down/50 text-down normal-case">untrusted</Badge>}
      className="max-w-80 text-[13px] leading-normal"
    >
      This description is user-supplied. Read the challenge and its verifier’s rules before trading.{' '}
      <Link href="/pitfalls" className="text-accent underline">
        Common pitfalls and scam tactics
      </Link>
      .
    </HoverPopover>
  );
}

/** When it was opened and by whom, and a way to report a misleading problem. */
function Meta({ problem, compact = false }: { problem: ProblemJson; compact?: boolean }) {
  const subject = `Misleading challenge: ${shortId(problem.number)} ${plainTitle(problem.title)}`;
  const body = [
    `Page: ${problem.url}`,
    ...problem.markets.map(
      (m) =>
        `Market ${m.id}: ${m.challenge.slug}${m.challenge.locator.git ? ` @ ${m.challenge.locator.git.commit}` : ''}`,
    ),
    '',
    'What is misleading:',
  ].join('\n');
  const report = `mailto:${CONTRACTS_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  return (
    <dl
      className={cn(
        'grid grid-cols-[auto_1fr] items-baseline gap-x-4 font-sans',
        compact ? 'gap-y-0.5 text-xs' : 'gap-y-1 text-[13px]',
      )}
    >
      <dt className="text-muted">created</dt>
      <dd className="font-mono">{day(problem.createdAt)}</dd>
      {problem.creator && (
        <>
          <dt className="text-muted">by</dt>
          <dd className="flex justify-between gap-3">
            <Link href={problem.creator.url} className="hover:underline">
              <AccountHandle handle={problem.creator.handle} official={problem.creator.official} />
            </Link>
          </dd>
        </>
      )}
      <dd className="col-span-2 text-right">
        <a href={report} className="text-muted underline hover:text-ink" title="Report a misleading problem by email">
          Report
        </a>
      </dd>
    </dl>
  );
}

type Tab = 'history' | 'prediction' | 'trades' | 'book' | 'holders';

/**
 * The markets' data in two tabs (issue #77): the price history (by trade or by
 * time, with a zoom) and the prediction plot. Every trade is in Activity, beside
 * the discussion (#171). Hovering a market here or there brings it forward in both.
 *
 * Pro also keeps Trades, Book and Holders here, with "Solved by" alongside to change the market in view.
 */
function DataSection({
  markets,
  fills,
  colorOf,
  focusId,
  onHover,
  onPick,
  ahead,
  onAhead,
  trades,
  book,
  holders,
  aside,
}: {
  markets: MarketJson[];
  fills: Record<string, FillJson[]>;
  colorOf: (id: string) => string;
  focusId: string | null;
  onHover: (id: string | null) => void;
  /** Picks a market (or unpicks the one picked): by a click on its line in the history. */
  onPick: (id: string) => void;
  /** The zoom of the Prediction tab, from now on, shared with the trading widget (#77); `null` is all of it. */
  ahead: [number, number] | null;
  onAhead: (v: [number, number]) => void;
  /** The extra data tabs in the pro layout. */
  trades?: React.ReactNode;
  book?: React.ReactNode;
  holders?: React.ReactNode;
  /** Beside the tabs, on a wide screen (the pro layout's "Solved by", #211). */
  aside?: React.ReactNode;
}) {
  const [requestedTab, setTab] = useState<Tab>('history');
  const panels = { trades, book, holders };
  const extraTabs = (['trades', 'book', 'holders'] as const).filter((name) => panels[name]);
  const tabs: Tab[] = ['history', 'prediction', ...extraTabs];
  const tab = tabs.includes(requestedTab) ? requestedTab : 'history';
  const [linear, setLinear] = useState(false);
  const now = useMountedNow(markets);
  const series = markets.map((m) => ({ market: m, fills: fills[m.id] ?? [] }));
  const points = useMemo(() => dueDateHistory(series), [fills, markets]); // eslint-disable-line react-hooks/exhaustive-deps
  const times = points.map((p) => Date.parse(p.at));
  // The earliest market creation of the problem, for the chart's axis and the slider under it (#387).
  const start = axisStart(markets, now);
  const end = Math.max(now, times[times.length - 1] ?? now);
  const [zoom, setZoom] = useState<[number, number] | null>(null);
  const range: [number, number] = zoom ?? [start, end];
  const zoomed = zoomPoints(points, range);
  const several = markets.length > 1;
  const endings = markets.map((m) =>
    m.status === 'resolved' && m.resolvedOutcome ? m.resolvedOutcome.toUpperCase() : null,
  );
  const charted = series.some((s) => s.fills.length > 0);
  const focusIndex = focusId ? markets.findIndex((m) => m.id === focusId) : -1;
  // The brush's faint line: the focused market's, else the first.
  const lineIndex = Math.max(0, focusIndex);
  const brushLine = points
    .map((p) => ({ at: Date.parse(p.at), v: p.prices[lineIndex] }))
    .filter((p): p is { at: number; v: number } => p.v !== null);

  const groups = forecastGroups(markets.filter((m) => m.status === 'open'));
  const openMarkets = groups.map(([m]) => m);
  const [pickedForecast, setPickedForecast] = useState<string | null>(null);
  const open =
    groups.find((group) => forecastPair(group[0]) === pickedForecast) ??
    groups.find((group) => group.some((m) => m.id === focusId)) ??
    groups[0] ??
    [];
  const f = forecast(
    open.map((m) => ({ at: Date.parse(m.dueAt), price: yesOf(m), weight: weightOf(m, m.reference) })),
    now,
  );

  const last = f?.curve.at(-1)?.at;
  const predictionRange = ahead && last !== undefined && ahead[1] > now && ahead[1] <= last ? ahead : undefined;

  const panelClassName = cn('pt-4', aside && 'h-96 overflow-y-auto');
  const historyScale = charted && (
    <div className="flex items-center gap-2 font-sans text-xs text-muted">
      scale
      {/* Underline the active scale. */}
      <ToggleGroup.Root
        type="single"
        value={linear ? 'time' : 'trades'}
        onValueChange={(v) => v && setLinear(v === 'time')}
        aria-label="Space the history by trade or by time"
        className="flex gap-2"
      >
        {(['trades', 'time'] as const).map((v) => (
          <ToggleGroup.Item
            key={v}
            value={v}
            className="cursor-pointer underline-offset-4 hover:text-ink data-[state=on]:text-ink data-[state=on]:underline max-sm:-my-3 max-sm:px-1.5 max-sm:py-3"
          >
            {v}
          </ToggleGroup.Item>
        ))}
      </ToggleGroup.Root>
    </div>
  );

  return (
    <section
      aria-label="Markets"
      className={cn('mt-10', aside && 'grid gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,1fr)_260px]')}
    >
      <Tabs
        value={tab}
        onValueChange={(t) => {
          setTab(t as Tab);
          track('problem_tab', { tab: t as Tab });
        }}
        className="min-w-0"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <TabsList aria-label="Market data" className="flex-wrap gap-x-5">
            {tabs.map((name) => (
              <TabsTrigger key={name} value={name} variant="underline" className="capitalize">
                {name}
              </TabsTrigger>
            ))}
          </TabsList>
          {!aside && tab === 'history' && historyScale}
        </div>
        <TabsContent value="history" className={panelClassName}>
          {aside && historyScale && <div className="mb-1 flex justify-end">{historyScale}</div>}
          {charted ? (
            <>
              <PriceChart
                points={zoomed}
                labels={several ? markets.map((m) => m.label) : ['YES']}
                binary={false}
                endings={endings}
                strong={several && focusIndex >= 0 ? focusIndex : null}
                colors={markets.map((m) => colorOf(m.id))}
                linear={linear}
                from={range[0]}
                onFocusLine={(i) => onHover(i === null ? null : (markets[i]?.id ?? null))}
                onPickLine={several ? (i) => markets[i] && onPick(markets[i].id) : undefined}
                legend={false}
              />
              {points.length > 2 && (
                <div className="mt-3">
                  <RangeBrush start={start} end={end} value={range} onChange={setZoom} line={brushLine} />
                </div>
              )}
            </>
          ) : (
            <p className="py-10 text-center text-muted">No trades yet.</p>
          )}
        </TabsContent>
        <TabsContent value="prediction" className={panelClassName}>
          {groups.length > 1 && (
            <label className="mb-3 inline-flex flex-wrap items-baseline gap-2 font-sans text-sm text-muted">
              Forecast for
              <NativeSelect
                value={forecastPair(open[0])}
                onChange={(e) => {
                  setPickedForecast(e.target.value);
                  const group = groups.find((g) => forecastPair(g[0]) === e.target.value);
                  if (group) onAhead([now, Math.max(...group.map((m) => Date.parse(m.dueAt)))]);
                }}
              >
                {groups.map(([m]) => (
                  <option key={forecastPair(m)} value={forecastPair(m)}>
                    {forecastLabel(m, openMarkets)}
                  </option>
                ))}
              </NativeSelect>
            </label>
          )}
          {f ? (
            <>
              <PredictionPlot
                f={f}
                markets={open.map((m) => ({
                  id: m.id,
                  at: Date.parse(m.dueAt),
                  yes: yesOf(m),
                  color: colorOf(m.id),
                }))}
                height={230}
                axes
                highlight={focusId}
                onHighlight={onHover}
                range={predictionRange}
              />
              {f.expected === null && (
                <p className="mt-2 font-sans text-[13px] text-subtle">
                  The markets give no chance of a proof by their due dates.
                </p>
              )}
              {/* The same zoom as the trading widget's timeline (#77). */}
              {open.length > 1 && (
                <div className="mt-3">
                  <RangeBrush
                    start={f.from}
                    end={f.curve[f.curve.length - 1].at}
                    value={predictionRange ?? [f.from, f.curve[f.curve.length - 1].at]}
                    onChange={onAhead}
                    line={f.curve.map((p) => ({ at: p.at, v: p.price }))}
                    startLabel="now"
                  />
                </div>
              )}
            </>
          ) : (
            <p className="py-10 text-center text-muted">No open market to predict from.</p>
          )}
        </TabsContent>
        {extraTabs.map((name) => (
          <TabsContent
            key={name}
            value={name}
            className={cn(panelClassName, aside && 'flex flex-col data-[state=inactive]:hidden')}
          >
            {panels[name]}
          </TabsContent>
        ))}
      </Tabs>
      {aside && <div>{aside}</div>}
    </section>
  );
}

/**
 * Activity, beside the discussion (#171, after Polymarket's): every trade, newest first, each naming its
 * market in the chart's colours; the picked market's only, once one is picked. Hovering a trade brings its
 * market forward in the chart.
 */
function Activity({
  markets,
  fills,
  colorOf,
  focusId,
  pickedId,
  onHover,
  onPick,
  inTab = false,
}: {
  markets: MarketJson[];
  fills: Record<string, FillJson[]>;
  colorOf: (id: string) => string;
  focusId: string | null;
  pickedId: string | null;
  onHover: (id: string | null) => void;
  onPick: (id: string) => void;
  /** Fills the space left by the controls in a pro market data tab. */
  inTab?: boolean;
}) {
  const [shown, setShown] = useState(TAPE_SHOWN);
  const several = markets.length > 1;
  const picked = markets.find((m) => m.id === pickedId) ?? null;
  const tape: TapeFill[] = (picked ? [picked] : markets)
    .flatMap((m) => (fills[m.id] ?? []).map((x) => ({ ...x, market: m.label })))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const byLabel = new Map(markets.map((m) => [m.label, m.id]));
  return (
    <>
      {/* Picking a due date in "Solved by" shows its trades only (#78). */}
      {picked && several && (
        <p className="mb-2 flex shrink-0 items-center gap-2 font-sans text-[13px] text-muted">
          <span aria-hidden="true" className="size-2 rounded-full" style={{ background: colorOf(picked.id) }} />
          Trades {picked.label}
          <Button type="button" variant="link" onClick={() => onPick(picked.id)}>
            show all
          </Button>
        </p>
      )}
      {/* A box of its own height that loads older trades as it is scrolled to the end (#78). */}
      <ScrollArea
        axis="y"
        className={inTab && tape.length > 0 ? 'flex min-h-0 flex-1 flex-col' : undefined}
        scrollClassName={cn('overflow-x-auto', inTab ? 'min-h-0 flex-1' : 'max-h-[32rem]')}
      >
        <TapeTable
          fills={tape.slice(0, shown)}
          n={2}
          absolute
          short
          colorOf={(label) => {
            const id = byLabel.get(label);
            return id ? colorOf(id) : undefined;
          }}
          // With one market every trade is its own: nothing to tell apart.
          highlight={(label) => several && !!label && !!focusId && byLabel.get(label) === focusId}
          onHover={(label) => onHover(label ? (byLabel.get(label) ?? null) : null)}
          caption={null}
        />
        {tape.length > shown && <LoadMore onVisible={() => setShown((n) => n + 30)} />}
      </ScrollArea>
      {!inTab && tape.length === 0 && <p className="py-6 text-center text-muted">No trades yet.</p>}
    </>
  );
}

/**
 * "Now" for the charts and the markets list. The server and the first client render must agree, or React reports a
 * hydration mismatch (the chart's end differs by the milliseconds between the two) and the dev overlay covers the page
 * (#333). So the first value comes from the data (the latest market creation) and the clock is read once mounted.
 */
function useMountedNow(markets: readonly { createdAt: string }[]): number {
  const [now, setNow] = useState(() =>
    markets.reduce((latest, m) => Math.max(latest, Date.parse(m.createdAt) || 0), 0),
  );
  // The clock is read after the first render on purpose: the server cannot know it.
  useEffect(() => setNow(Date.now()), []); // eslint-disable-line react-hooks/set-state-in-effect
  return now;
}

/** Calls `onVisible` when it scrolls into view: put it after a list that loads more at its end. */
function LoadMore({ onVisible }: { onVisible: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const call = useRef(onVisible);
  useEffect(() => {
    call.current = onVisible;
  });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => e.isIntersecting && call.current());
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    <div ref={ref} className="py-2 text-center font-sans text-xs text-muted">
      Loading older trades…
    </div>
  );
}

/**
 * The chart's points from `a` to `b`: those inside, between the prices in force at `a` and at `b`, so the lines run
 * across the whole window even where it holds a few trades or none (a window of hours, #77).
 */
function zoomPoints<T extends { at: string }>(points: T[], [a, b]: [number, number]): T[] {
  const before = points.findLast((p) => Date.parse(p.at) < a);
  const inside = points.filter((p) => {
    const t = Date.parse(p.at);
    return t >= a && t <= b;
  });
  const out = before ? [{ ...before, at: new Date(a).toISOString() }, ...inside] : inside;
  const last = out[out.length - 1];
  const after = points.some((p) => Date.parse(p.at) > b);
  if (last && after && Date.parse(last.at) < b) out.push({ ...last, at: new Date(b).toISOString() });
  return out;
}

/**
 * "Solved by …?": every market, a row each, in the chart's colours: its due
 * date, volume and YES price with its change over a day. Hovering a row
 * brings the market forward in the chart and the plot; a click picks it for
 * the trade box (again: unpicks it).
 */
function SolvedBy({
  markets,
  fills,
  now,
  colorOf,
  focusId,
  pickedId,
  onHover,
  onPick,
}: {
  markets: MarketJson[];
  fills: Record<string, FillJson[]>;
  now: number;
  colorOf: (id: string) => string;
  focusId: string | null;
  pickedId: string | null;
  onHover: (id: string | null) => void;
  onPick: (id: string) => void;
}) {
  const mixed = forecastGroups(markets).length > 1;
  return (
    <div>
      <h2 className="border-b border-rule pb-2 text-[20px] font-normal">Solved by …?</h2>
      <ul className="mt-2">
        {markets.map((m) => {
          const yes = yesOf(m);
          const before = m.status === 'open' ? yesAt(fills[m.id] ?? [], now - DAY) : null;
          const change = before === null ? null : yes - before;
          const arrow = change !== null && Math.abs(change) >= 0.005;
          return (
            <li key={m.id}>
              {/* The market's details in a card at once on hover (#77), beside the list. */}
              <HoverCard.Root openDelay={0} closeDelay={80}>
                <HoverCard.Trigger asChild>
                  <button
                    type="button"
                    onPointerEnter={() => onHover(m.id)}
                    onPointerLeave={() => onHover(null)}
                    onFocus={() => onHover(m.id)}
                    onBlur={() => onHover(null)}
                    onClick={() => onPick(m.id)}
                    aria-pressed={pickedId === m.id}
                    className={cn(
                      'grid w-full cursor-pointer grid-cols-[auto_1fr_auto_auto] items-baseline gap-x-3 px-2 py-2 text-left font-mono text-[13px] max-sm:py-3',
                      focusId === m.id && 'bg-highlight',
                      pickedId === m.id && 'outline outline-1 outline-rule-strong',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className="size-2.5 self-center rounded-full"
                      style={{ background: colorOf(m.id) }}
                    />
                    <span className="sr-only">{marketDetails(m, pickedId === m.id)}</span>
                    {/* Due today: the time, not the date (#78). */}
                    <span className="text-ink">
                      {day(m.dueAt) === day(new Date(now)) ? `${clock(m.dueAt)} UTC` : shortDay(m.dueAt)}
                      {mixed && <span className="block font-sans text-xs text-muted">{forecastLabel(m, markets)}</span>}
                    </span>
                    <span className="text-muted">{money(m.volumeMicro, 0)}</span>
                    <span className="min-w-14 text-right whitespace-nowrap">
                      {m.status === 'resolved' && m.resolvedOutcome ? (
                        <span className={m.resolvedOutcome === 'yes' ? 'text-up' : 'text-down'}>
                          {m.resolvedOutcome.toUpperCase()} ✓
                        </span>
                      ) : m.status === 'closed' ? (
                        <Tip
                          content={
                            m.resubmitUntil
                              ? `Past its due date. ${resubmitNote(m.resubmitUntil)}`
                              : 'Past its due date: waiting for a verdict'
                          }
                        >
                          <span className="text-xs text-muted">{m.resubmitUntil ? 'waiting' : 'verifying'}</span>
                        </Tip>
                      ) : (
                        <>
                          {arrow && (
                            <span
                              aria-hidden="true"
                              className={cn(
                                'mr-1 inline-block align-[0.05em] text-[13px] leading-none',
                                change! > 0 ? 'text-up' : 'text-down',
                              )}
                            >
                              {change! > 0 ? '▲' : '▼'}
                            </span>
                          )}
                          {pct(yes)}
                        </>
                      )}
                    </span>
                  </button>
                </HoverCard.Trigger>
                <HoverCard.Portal>
                  <HoverCard.Content
                    side="left"
                    align="start"
                    sideOffset={10}
                    collisionPadding={16}
                    className="z-50 w-72 border border-frame bg-card p-3 font-sans text-[13px] shadow-sm"
                  >
                    <MarketDetails m={m} picked={pickedId === m.id} color={colorOf(m.id)} />
                  </HoverCard.Content>
                </HoverCard.Portal>
              </HoverCard.Root>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** "27.11.27", UTC. */
function shortDay(iso: string): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getUTCDate())}.${two(d.getUTCMonth() + 1)}.${two(d.getUTCFullYear() % 100)}`;
}

/**
 * Description links preview the related problem; discussion links preview
 * the specific comment that mentions this problem.
 */
function Related({ cards }: { cards: CardJson[] }) {
  if (cards.length === 0) return null;
  return (
    <>
      {cards.length > 0 && (
        <section aria-labelledby="related" className="mt-12">
          <SectionHeading as="h2" id="related" className="mb-2">
            Related
          </SectionHeading>
          <VerifierLabelScope verifiers={cards.map((c) => c.verifier)}>
            <PreviewLinks>
              {cards.map((c) => (
                <PreviewLink key={c.problem.id} href={problemPath(c.problem)} title={c.problem.title}>
                  <ProblemCard card={c} size="large" />
                </PreviewLink>
              ))}
            </PreviewLinks>
          </VerifierLabelScope>
        </section>
      )}
    </>
  );
}

/** Previews of the comments from other problems that link here (#18). */
function MentionedIn({ comments }: { comments: CommentEntryJson[] }) {
  if (comments.length === 0) return null;
  return (
    <section aria-labelledby="mentioned" className="mt-6">
      <h2 id="mentioned" className="mb-2 font-sans text-xs text-muted">
        Mentioned in discussions of
      </h2>
      <PreviewLinks>
        {comments.map((comment) => (
          <PreviewLink key={comment.id} href={commentPath(comment.id)} title={comment.problem.title}>
            <div className="border border-rule bg-card px-3 py-2">
              <div className="text-[15px] wrap-break-word">
                <TitleText title={comment.problem.title} />
              </div>
              <p className="mt-1 line-clamp-4 font-sans text-xs wrap-break-word text-muted">
                <CommentEntryDetails comment={comment} />
              </p>
            </div>
          </PreviewLink>
        ))}
      </PreviewLinks>
    </section>
  );
}

function PreviewLinks({ children }: { children: React.ReactNode }) {
  return (
    <ScrollArea scrollClassName="pb-1">
      <ul className="flex w-max gap-3">{children}</ul>
    </ScrollArea>
  );
}

function PreviewLink({ href, title, children }: { href: string; title: string; children: React.ReactNode }) {
  return (
    <li className="shrink-0">
      <HoverCard.Root openDelay={80} closeDelay={60}>
        <HoverCard.Trigger asChild>
          <Link
            href={href}
            className="block max-w-64 truncate border border-rule bg-card px-3 py-1.5 text-[15px] hover:border-rule-strong focus-visible:outline-2 focus-visible:-outline-offset-2"
          >
            <TitleText title={title} />
          </Link>
        </HoverCard.Trigger>
        <HoverCard.Portal>
          <HoverCard.Content
            side="top"
            align="start"
            sideOffset={8}
            collisionPadding={16}
            className="z-50 w-[min(640px,calc(100vw-32px))] shadow-md"
          >
            {children}
          </HoverCard.Content>
        </HoverCard.Portal>
      </HoverCard.Root>
    </li>
  );
}

/** It trades no more and its tape is final. */
function ended(m: MarketJson): boolean {
  return m.status === 'resolved' || m.status === 'voided';
}

/**
 * A banner for a market an admin paused or voided (issue #16), with the
 * admin's reason, where everybody sees it.
 */
function AdminNotice({ market, several }: { market: MarketJson; several: boolean }) {
  if (!market.pause && !market.voided) return null;
  const which = several ? `The market ${market.label}` : 'This market';
  return (
    <div role="status" className="mt-6 border border-rule-strong bg-card px-4 py-3 font-sans text-sm">
      {market.pause ? (
        <>
          <b>{which} is paused by an admin</b> since {day(market.pause.since)}: {market.pause.reason}
          <div className="mt-1 text-muted">
            No trading until it is resumed. Proofs can still be submitted: they are kept and verified once it is
            resumed, and it is not decided until then. When it is resumed, its due date moves out by the time it was
            paused.
          </div>
        </>
      ) : (
        <>
          <b>{which} was voided by an admin</b> on {day(market.voided!.at)}: {market.voided!.reason}
          <div className="mt-1 text-muted">
            It ended without an outcome, and every order was reversed: each trader got back what they paid in net, and
            gave back what they took out above that.
          </div>
        </>
      )}
    </div>
  );
}
