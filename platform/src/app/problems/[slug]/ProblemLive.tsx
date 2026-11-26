'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Markdown } from '@/components/Markdown';
import { PriceChart } from '@/components/PriceChart';
import {
  dueDateHistory,
  type FillJson,
  type MarketJson,
  type PositionJson,
  type ProblemJson,
} from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { Button, SectionHeading } from '@/components/ui';
import { day, pct } from '@/lib/format';
import type { Statement as StatementJson } from '@/lib/statement';
import { FollowButton } from './FollowButton';
import { Links, type LinksJson } from './Links';
import { Comments, type CommentListJson } from './Comments';
import { Positions } from './Positions';
import { Statement } from './Statement';
import { TapeTable } from './TapeTable';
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
  /** How the problem links to others, and where else it is discussed. */
  links: LinksJson;
  viewer: {
    signedIn: boolean;
    handle: string | null;
    balanceMicro: string | null;
    following: boolean;
    positions: PositionJson[];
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
 * The market a page opens on: the one asked for, else the next to close
 * that is still open, else the last one.
 */
function defaultMarket(markets: MarketJson[], wanted: string | null): MarketJson | undefined {
  return (
    markets.find((m) => m.slug === wanted) ?? markets.find((m) => m.status === 'open') ?? markets[markets.length - 1]
  );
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
  const [selectedId, setSelectedId] = useState(() => defaultMarket(initial.problem.markets, initial.selected)?.id);
  // Bumped after the viewer trades, so the discussion re-reads their stake.
  const [version, setVersion] = useState(0);
  const filled = useCallback(() => setVersion((v) => v + 1), []);
  // Markets whose final tape is loaded: resolved ones never trade again.
  const final = useRef(new Set(initial.problem.markets.filter((m) => m.status === 'resolved').map((m) => m.id)));

  const refresh = useCallback(async () => {
    try {
      const p = await json<ProblemJson>(`/api/v1/problems/${problemId}`);
      const live = p.markets.filter((m) => !final.current.has(m.id));
      const tapes = await Promise.all(live.map((m) => allFills(m.id)));
      for (const m of live) if (m.status === 'resolved') final.current.add(m.id);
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
  const market = markets.find((m) => m.id === selectedId) ?? defaultMarket(markets, null);
  const live = markets.some((m) => m.status !== 'resolved');
  const traded = markets.some((m) => m.orderCount > 0);
  usePoll(refresh, live ? (traded ? 5_000 : 15_000) : 0);

  // Picking a market puts it in the address, so the page can be shared or reloaded on it.
  const select = useCallback(
    (id: string) => {
      setSelectedId(id);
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

  const id = market.id;
  const tape = fills[id] ?? [];
  const yes = market.outcomes.find((o) => o.label === 'yes') ?? market.outcomes[0];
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

  return (
    <>
      <div className="mt-2 text-center font-mono text-[13px] text-muted">
        {market.verifier.name} · {several ? `${markets.length} markets` : statusLine(market)}
        {viewer.signedIn && (
          <>
            {' · '}
            <FollowButton problemId={problemId} initial={initial.viewer.following} />
          </>
        )}
      </div>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">
        {problem.question}
      </h1>
      {(problem.description || leanUrl) && (
        <Markdown className="mx-auto mt-3 max-w-[640px] text-center text-[15px] leading-[1.55] text-subtle">
          {withLeanLink(problem.description ?? '', leanUrl)}
        </Markdown>
      )}
      {statement && <Statement statement={statement} />}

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

      {charted && (
        <div className="py-4">
          <PriceChart
            points={points}
            labels={several ? markets.map((m) => m.label) : ['YES']}
            binary={false}
            endings={endings}
            strong={several ? markets.findIndex((m) => m.id === id) : null}
            caption={
              several ? (
                <>
                  <b>Figure 1.</b> YES price of each market; the one picked in the trade box is the heavier line.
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
          <Positions positions={held} onFilled={onFilled} />
        </div>
      )}

      <div
        className={
          tape.length === 0 ? 'mx-auto mt-10 max-w-[480px]' : 'mt-10 grid grid-cols-2 gap-10 max-md:grid-cols-1'
        }
      >
        {tape.length > 0 && (
          <div>
            <SectionHeading className="mb-3">Recent trades{several && ` · ${market.label}`}</SectionHeading>
            <div className="overflow-x-auto">
              <TapeTable fills={recent} n={held.length > 0 ? 2 : 1} />
            </div>
            {tape.length > TAPE_SHOWN && (
              <div className="mt-2 text-right font-serif text-sm">
                <Button asChild variant="quiet">
                  <Link href={`/markets/${market.slug}/trades`}>all {tape.length.toLocaleString('en')} trades →</Link>
                </Button>
              </div>
            )}
          </div>
        )}
        <div className="self-center max-md:order-first">
          <TradeBox
            markets={markets}
            market={market}
            onSelect={select}
            cashMicro={viewer.balanceMicro === null ? null : BigInt(viewer.balanceMicro)}
            signedIn={viewer.signedIn}
            onFilled={onFilled}
          />
        </div>
      </div>

      <Links links={initial.links} />

      <Comments
        problemId={problemId}
        initial={initial.comments}
        viewer={{ signedIn: viewer.signedIn, handle: viewer.handle }}
        version={version}
      />
    </>
  );
}

function statusLine(m: MarketJson): string {
  if (m.status === 'resolved') return `resolved ${m.resolvedAt ? day(m.resolvedAt) : ''}`;
  if (m.status === 'open') return `open since ${day(m.createdAt)}`;
  return `closed ${day(m.dueAt)}, verifying`;
}

/**
 * The description, in Markdown, with a link to the Lean formulation after its
 * last sentence. The URL is ours (`lib/locators.ts`, `lib/statement.ts`), not
 * the challenge author's; it is added only if it is a plain https URL, so it
 * cannot break out of the link.
 */
function withLeanLink(description: string, url: string | null): string {
  if (!url || !/^https:\/\/[^\s<>]+$/.test(url)) return description;
  const link = `[Lean formulation →](<${url}>)`;
  return description.trim() ? `${description.trimEnd()} ${link}` : link;
}
