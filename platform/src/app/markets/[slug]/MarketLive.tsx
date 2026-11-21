'use client';

import { useCallback, useEffect, useState } from 'react';
import { PriceChart } from '@/components/PriceChart';
import { yesHistory, type FillJson, type MarketJson, type PositionJson } from '@/components/market-types';
import { OUTCOME, ui } from '@/components/ui';
import { day, pct, qed, UNIT } from '@/lib/format';
import { Comments, type CommentListJson } from './Comments';
import { Positions } from './Positions';
import { TapeTable } from './TapeTable';
import { TradeBox } from './TradeBox';

export interface Initial {
  market: MarketJson;
  /** Every fill, oldest first. */
  fills: FillJson[];
  /** The discussion's first page. */
  comments: CommentListJson;
  viewer: { signedIn: boolean; handle: string | null; balanceMicro: string | null; positions: PositionJson[] };
}

const TAPE_SHOWN = 20;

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
 * Adapted from acceptodds' `MarketLive`: a market's odds, price chart, trade
 * box, tape and the viewer's positions, kept live by polling the public API.
 */
export function MarketLive({ initial }: { initial: Initial }) {
  const id = initial.market.id;
  const [market, setMarket] = useState(initial.market);
  const [fills, setFills] = useState(initial.fills);
  const [viewer, setViewer] = useState(initial.viewer);
  // Bumped after the viewer trades, so the discussion re-reads their stake.
  const [version, setVersion] = useState(0);
  const filled = useCallback(() => {
    setVersion((v) => v + 1);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [m, f] = await Promise.all([json<MarketJson>(`/api/v1/markets/${id}`), allFills(id)]);
      setMarket(m);
      setFills(f);
      if (initial.viewer.signedIn) {
        const [me, pos] = await Promise.all([
          json<{ balanceMicro: string }>('/api/v1/me', 'same-origin'),
          json<{ items: PositionJson[] }>('/api/v1/me/positions', 'same-origin'),
        ]);
        setViewer({
          signedIn: true,
          handle: initial.viewer.handle,
          balanceMicro: me.balanceMicro,
          positions: pos.items.filter((p) => p.marketId === id),
        });
      }
    } catch {
      // A failed poll keeps the last board; the next one tries again.
    }
  }, [id, initial.viewer.signedIn, initial.viewer.handle]);

  const live = market.status === 'open' || market.status === 'pending';
  usePoll(refresh, live ? (market.orderCount === 0 ? 15_000 : 5_000) : 0);

  const tradable = market.status === 'open';
  const yes = market.outcomes.find((o) => o.label === 'yes') ?? market.outcomes[0];
  const points = yesHistory(fills, market.createdAt);
  const untraded = fills.length === 0;
  const recent = [...fills].reverse().slice(0, TAPE_SHOWN);
  const held = viewer.positions.filter((p) => BigInt(p.sharesMicro) > 0n);

  return (
    <>
      <div className="mt-2 text-center font-mono text-[13px] text-muted">
        {market.problem.resolver} · {statusLine(market)} · bounty {qed(market.fundedMicro, 0)} {UNIT}
      </div>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">
        {market.problem.title}
      </h1>
      {market.problem.description && (
        <div className="mx-auto mt-3 max-w-[640px] text-center text-[14px] leading-[1.55] whitespace-pre-line text-muted">
          {market.problem.description}
        </div>
      )}

      <div className="my-7 flex flex-wrap justify-center gap-x-9 gap-y-2 text-[22px]">
        {market.outcomes.map((o) => (
          <span key={o.id} className={o.id === yes.id ? OUTCOME[o.label].text : 'text-muted'}>
            <b>{pct(o.price)}</b> {o.label.toUpperCase()}
            {market.resolvedOutcome === o.label && ' ✓'}
          </span>
        ))}
      </div>

      {!untraded && (
        <div className="py-4">
          <PriceChart
            points={points}
            labels={market.outcomes.map((o) => o.label.toUpperCase())}
            caption={
              <>
                <b>Figure 1.</b> YES price since opening.
              </>
            }
          />
        </div>
      )}

      {held.length > 0 && (
        <div className="mt-10">
          <h3 className={`${ui.section} mb-3`}>Your positions</h3>
          <Positions
            marketId={id}
            positions={held}
            tradable={tradable}
            onFilled={() => {
              void refresh();
              filled();
            }}
          />
        </div>
      )}

      <div className={untraded ? 'mx-auto mt-10 max-w-[480px]' : 'mt-10 grid grid-cols-2 gap-10 max-md:grid-cols-1'}>
        {!untraded && (
          <div>
            <h3 className={`${ui.section} mb-3`}>Recent trades</h3>
            <div className="overflow-x-auto">
              <TapeTable fills={recent} n={held.length > 0 ? 2 : 1} />
            </div>
          </div>
        )}
        <div className="max-md:order-first">
          {tradable ? (
            <TradeBox
              market={market}
              cashMicro={viewer.balanceMicro === null ? null : BigInt(viewer.balanceMicro)}
              signedIn={viewer.signedIn}
              onFilled={() => {
                void refresh();
                filled();
              }}
            />
          ) : (
            <div className={ui.box}>
              <h3 className={ui.boxHeading}>
                {market.status === 'resolved' ? 'Resolved' : market.status === 'pending' ? 'Not open yet' : 'Void'}
              </h3>
              {market.status === 'resolved' ? (
                <div>
                  <b className={market.resolvedOutcome ? OUTCOME[market.resolvedOutcome].text : ''}>
                    {market.resolvedOutcome?.toUpperCase()}
                  </b>
                  {market.resolvedAt && <span className="text-muted"> on {day(market.resolvedAt)}</span>}, by a verified
                  submission.
                </div>
              ) : market.status === 'pending' ? (
                <div className="text-muted">The problem is still being validated.</div>
              ) : (
                <div className="text-muted">The problem failed validation; funding was refunded.</div>
              )}
            </div>
          )}
        </div>
      </div>

      <Comments
        marketId={id}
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
  return m.status;
}
