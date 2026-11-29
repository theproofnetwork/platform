'use client';

import { Plus } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Markdown } from '@/components/Markdown';
import { PositionsTable } from '@/components/PositionsTable';
import { PriceChart } from '@/components/PriceChart';
import { ShareDialog } from '@/components/ShareDialog';
import { shortId } from '@/lib/problem-numbers';
import { track } from '@/lib/track';
import {
  dueDateHistory,
  pickedMarket,
  type FillJson,
  type MarketJson,
  type PositionJson,
  type ProblemJson,
} from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { Badge, Button, SectionHeading } from '@/components/ui';
import { day, pct } from '@/lib/format';
import { createPath, submitPath } from '@/lib/paths';
import type { Statement as StatementJson } from '@/lib/statement';
import { FollowButton } from './FollowButton';
import { MarketAdmin } from './MarketAdmin';
import { ProblemTags } from './ProblemTags';
import { Links, type LinksJson } from './Links';
import { Comments, type CommentListJson, type CommentThreadJson } from './Comments';
import { Statement } from './Statement';
import { TapeTable, type TapeFill } from './TapeTable';
import { MarketContract } from './MarketContract';
import { TradeBox } from './TradeBox';

export interface Initial {
  problem: ProblemJson;
  /** Every fill of every market, oldest first, by market id. */
  fills: Record<string, FillJson[]>;
  /** The Lean statement of each challenge the markets are on, by challenge id, when it could be fetched. */
  statements: Record<string, StatementJson>;
  /** The market the trade box opens on, by slug (`?market=`), if one was asked for. */
  selected: string | null;
  /** The discussion's first page. */
  comments: CommentListJson;
  /** The comment a link opened the page on (`?comment=`), with its thread; issue #37. */
  linked: CommentThreadJson | null;
  /** How the problem links to others, and where else it is discussed. */
  links: LinksJson;
  viewer: {
    signedIn: boolean;
    handle: string | null;
    balanceMicro: string | null;
    following: boolean;
    positions: PositionJson[];
    /** May change the problem's tags: its creator, or an admin. */
    canTag: boolean;
    /** Sees the admin's controls: pause, resume and void a market (issue #16). The API checks again. */
    isAdmin: boolean;
  };
}

/** Fills in the page's tape; the rest are on `/markets/[slug]/trades`. */
const TAPE_SHOWN = 7;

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

/**
 * A problem's page, kept live by polling the public API: every market on it
 * in one chart, the picked market's odds, tape and trade box, the viewer's
 * positions across the markets, and the problem's discussion. Adapted from
 * acceptodds' `MarketLive`.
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
  // Bumped after the viewer trades, so the discussion re-reads their stake.
  const [version, setVersion] = useState(0);
  const filled = useCallback(() => setVersion((v) => v + 1), []);
  // Markets whose final tape is loaded: resolved and voided ones never trade again.
  const final = useRef(new Set(initial.problem.markets.filter((m) => ended(m)).map((m) => m.id)));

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
        const [me, pos] = await Promise.all([
          json<{ balanceMicro: string }>('/api/v1/me', 'same-origin'),
          json<{ items: PositionJson[] }>('/api/v1/me/positions', 'same-origin'),
        ]);
        setViewer((v) => ({
          ...v,
          balanceMicro: me.balanceMicro,
          positions: pos.items.filter((x) => ids.has(x.marketId)),
        }));
      }
    } catch {
      // A failed poll keeps the last board; the next one tries again.
    }
  }, [problemId, initial.viewer.signedIn]);

  const markets = problem.markets;
  const picked = pickedMarket(markets, selectedId);
  const market = picked ?? leadMarket(markets);
  const live = markets.some((m) => !ended(m));
  const traded = markets.some((m) => m.orderCount > 0);
  usePoll(refresh, live ? (traded ? 5_000 : 15_000) : 0);

  // Picking a market puts it in the address, so the page can be shared or reloaded on it.
  const select = useCallback(
    (id: string) => {
      setSelectedId(id);
      track('market_picked');
      const picked = markets.find((m) => m.id === id);
      if (picked) {
        const url = new URL(window.location.href);
        url.searchParams.set('market', picked.slug);
        window.history.replaceState(null, '', url);
      }
    },
    [markets],
  );

  const onFilled = useCallback(() => {
    void refresh();
    filled();
  }, [refresh, filled]);

  if (!market) {
    return <h1 className="mt-2 text-center text-[30px] leading-tight font-normal">{problem.title}</h1>;
  }

  // The picked market's tape; with none picked, every market's, each fill naming its market.
  const tape: TapeFill[] = picked
    ? (fills[picked.id] ?? [])
    : markets
        .flatMap((m) => (fills[m.id] ?? []).map((f) => ({ ...f, market: m.label })))
        .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const statement = initial.statements[market.challenge.id] ?? null;
  // The theorem in the challenge's Lean module: its exact line when the source could be read.
  const leanUrl = statement?.url ?? market.challenge.sourceUrl;
  const several = markets.length > 1;
  // One line per market when there are several, the soonest due first; else this market's YES.
  const series = markets.map((m) => ({ market: m, fills: fills[m.id] ?? [] }));
  const points = dueDateHistory(series);
  // A line ends at its market's verdict, marked YES or NO there.
  const endings = markets.map((m) =>
    m.status === 'resolved' && m.resolvedOutcome ? m.resolvedOutcome.toUpperCase() : null,
  );
  const charted = series.some((s) => s.fills.length > 0);
  const recent = tape.toReversed().slice(0, TAPE_SHOWN);
  // In the markets' order, the soonest due first.
  const order = new Map(markets.map((m, i) => [m.id, i]));
  const held = viewer.positions
    .filter((p) => BigInt(p.sharesMicro) > 0n)
    .toSorted((a, b) => (order.get(a.marketId) ?? 0) - (order.get(b.marketId) ?? 0));

  // Proofs close the markets (issue #68): the form and every earlier attempt are on their own page.
  // Under the Lean statement, inside its frame; under the trade box when the statement could not be read.
  const submit = (
    <Button asChild variant="outline" size="md" className="bg-card">
      <Link href={submitPath(problem)}>
        {markets.some((m) => m.status === 'open') ? 'Submit a proof' : 'Proof submissions'}
      </Link>
    </Button>
  );

  return (
    <>
      <div className="mt-2 text-center font-mono text-[13px] text-muted">
        {/* Its short id (issue #38): what people write, and `P123` in a text links here. */}
        <span title={`Its short id: ${shortId(problem.number)} in a comment links here`}>
          {shortId(problem.number)}
        </span>{' '}
        · {market.verifier.name} · {several ? `${markets.length} markets` : statusLine(market)}
        {/* Whoever opened this market or made its challenge is banned (issue #80). */}
        {(market.creatorBanned || market.challenge.creatorBanned) && (
          <Badge tone="down" className="ml-2">
            creator banned
          </Badge>
        )}
      </div>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">
        {problem.question}
      </h1>
      {problem.description && (
        <Markdown className="mx-auto mt-3 max-w-[640px] text-center text-[15px] leading-[1.55] text-subtle">
          {problem.description}
        </Markdown>
      )}
      <ProblemTags
        problemId={problemId}
        tags={problem.tags}
        canEdit={viewer.canTag}
        onSaved={(tags) => setProblem((p) => ({ ...p, tags }))}
      />
      {/* Its links in one row under the description, then what the viewer can do with it in another. */}
      {leanUrl && isPlainHttps(leanUrl) && (
        <div className="mt-3 flex flex-wrap justify-center gap-x-4 gap-y-1 font-mono text-[13px]">
          <a
            href={leanUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => track('lean_opened')}
            className="text-accent hover:underline"
          >
            [Lean formulation]
          </a>
        </div>
      )}
      <div className="mt-2 flex flex-wrap justify-center gap-x-4 gap-y-1 font-mono text-[13px]">
        <FollowButton problemId={problemId} initial={initial.viewer.following} signedIn={viewer.signedIn} />
        <ShareDialog url={problem.shareUrl} text={problem.question} title="Share this problem" />
        {/* Another market on its statement, with a new due date (issue #72). */}
        <Button asChild variant="quiet">
          <Link href={`${createPath}?problem=${problem.number}`} title="Open another market on it, with a new due date">
            <Plus aria-hidden="true" strokeWidth={1.75} className="mr-1 inline-block size-3.5 -translate-y-px" />
            add market
          </Link>
        </Button>
      </div>
      {markets.map((m) => (
        <AdminNotice key={m.id} market={m} several={several} />
      ))}
      {statement && <Statement statement={statement} action={submit} />}

      {/* The picked market's odds; with none picked the chart's line ends give every market's. */}
      {picked ? <Odds market={picked} /> : <div className="mt-7" />}

      {charted && (
        <div className="py-4">
          <PriceChart
            points={points}
            labels={several ? markets.map((m) => m.label) : ['YES']}
            binary={false}
            endings={endings}
            strong={several && picked ? markets.indexOf(picked) : null}
            caption={
              several ? (
                <>
                  <b>Figure 1.</b> YES price of each market; picking one in the trade box brings its line forward.
                </>
              ) : (
                <>
                  <b>Figure 1.</b> YES price since opening.
                </>
              )
            }
          />
        </div>
      )}

      {held.length > 0 && (
        <div className="mt-10">
          <SectionHeading className="mb-3">Your positions</SectionHeading>
          <PositionsTable
            positions={held}
            onFilled={onFilled}
            caption={
              <>
                <b>Table 1.</b> Your positions in this problem’s markets.
              </>
            }
          />
        </div>
      )}

      <div
        className={
          tape.length === 0 ? 'mx-auto mt-10 max-w-[480px]' : 'mt-10 grid grid-cols-2 gap-10 max-md:grid-cols-1'
        }
      >
        {tape.length > 0 && (
          <div>
            <SectionHeading className="mb-3">
              Recent trades{several && ` · ${picked ? picked.label : 'all markets'}`}
            </SectionHeading>
            <div className="overflow-x-auto">
              <TapeTable fills={recent} n={held.length > 0 ? 2 : 1} />
            </div>
            {picked && tape.length > TAPE_SHOWN && (
              <div className="mt-2 text-right font-serif text-sm">
                <Button asChild variant="quiet">
                  <Link href={`/markets/${picked.slug}/trades`}>all {tape.length.toLocaleString('en')} trades →</Link>
                </Button>
              </div>
            )}
          </div>
        )}
        <div className="self-center max-md:order-first">
          <TradeBox
            markets={markets}
            market={picked}
            onSelect={select}
            cashMicro={viewer.balanceMicro === null ? null : BigInt(viewer.balanceMicro)}
            signedIn={viewer.signedIn}
            onFilled={onFilled}
          />
          {picked && (
            <div className="mt-1.5 text-right text-xs text-faint">
              <MarketContract market={picked} />
            </div>
          )}
          {!statement && <div className="mt-4 flex justify-center">{submit}</div>}
          {viewer.isAdmin && picked && <MarketAdmin market={picked} onDone={onFilled} />}
        </div>
      </div>

      <Links links={initial.links} />

      <Comments
        problemId={problemId}
        initial={initial.comments}
        linked={initial.linked}
        viewer={{ signedIn: viewer.signedIn, handle: viewer.handle }}
        version={version}
      />
    </>
  );
}

/** A market's label and status, then its odds, large. */
function Odds({ market }: { market: MarketJson }) {
  const yes = market.outcomes.find((o) => o.label === 'yes') ?? market.outcomes[0];
  return (
    <>
      <div className="mt-7 text-center font-mono text-[13px] text-muted">
        {market.label} · {statusLine(market)}
      </div>
      <div className="mt-1 mb-7 flex flex-wrap justify-center gap-x-9 gap-y-2 text-[22px]">
        {market.outcomes.map((o) => (
          <span key={o.id} className={o.id === yes.id ? OUTCOME[o.label].text : 'text-muted'}>
            <b>{pct(o.price)}</b> {o.label.toUpperCase()}
            {market.resolvedOutcome === o.label && ' ✓'}
          </span>
        ))}
      </div>
    </>
  );
}

function statusLine(m: MarketJson): string {
  if (m.status === 'resolved') return `resolved ${m.resolvedAt ? day(m.resolvedAt) : ''}`;
  if (m.status === 'voided') return `voided ${m.voided ? day(m.voided.at) : ''}`;
  if (m.pause) return `paused since ${day(m.pause.since)}`;
  if (m.status === 'open') return `open since ${day(m.createdAt)}`;
  return `closed ${day(m.dueAt)}, verifying`;
}

/** It trades no more and its tape is final. */
function ended(m: MarketJson): boolean {
  return m.status === 'resolved' || m.status === 'voided';
}

/**
 * A banner for a market an admin paused or voided (issue #16), with the
 * admin's reason, under the problem's head where everybody sees it.
 */
function AdminNotice({ market, several }: { market: MarketJson; several: boolean }) {
  if (!market.pause && !market.voided) return null;
  const which = several ? `The market ${market.label}` : 'This market';
  return (
    <div
      role="status"
      className="mx-auto mt-4 max-w-[640px] border border-rule-strong bg-card px-4 py-3 text-center font-sans text-sm"
    >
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

/**
 * Whether a URL is a plain https URL, safe to put in a link. The Lean
 * formulation's URL is ours (`lib/locators.ts`, `lib/statement.ts`), not the
 * challenge author's, but is checked all the same.
 */
function isPlainHttps(url: string): boolean {
  return /^https:\/\/[^\s<>]+$/.test(url);
}
