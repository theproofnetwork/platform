'use client';

import { useEffect, useState } from 'react';
import type { DepthInput } from '@/lib/book-depth';
import { fetchBook } from '@/lib/book-view';
import { makerUi } from '@/lib/maker-ui';
import type { MarketJson, OutcomeLabel, QuoteJson } from './market-types';

/**
 * Ported from acceptodds. The shares `stakeMicro` buys of outcome `idx` on the
 * board as given, rounded down, as the market's maker prices them (`lib/maker-ui.ts`).
 * The engine only takes a share count; quote it on the live board, and send that
 * quote, not the stake, as the order's bound.
 */
export function sharesForStake(market: MarketJson, idx: number, stakeMicro: bigint, resting?: DepthInput): bigint {
  return makerUi(market.maker).sharesForStake(market.outcomes, idx, stakeMicro, market.b, resting, market.makerParams);
}

/**
 * The resting orders of a market with a book, read again whenever `tick` changes (the polled board): what a buy meets
 * before the maker's levels, for the shares a stake pays for. `undefined` until read, and for a market without a book.
 */
export function useRestingDepth(marketId: string, hasBook: boolean, tick: unknown): DepthInput | undefined {
  const [read, setRead] = useState<{ marketId: string; depth: DepthInput } | null>(null);
  useEffect(() => {
    if (!hasBook) return;
    const abort = new AbortController();
    fetchBook(marketId, abort.signal)
      .then((v) => setRead({ marketId, depth: v.depth }))
      // A failed read keeps the last one; the next poll tries again.
      .catch(() => {});
    return () => abort.abort();
  }, [marketId, hasBook, tick]);
  return hasBook && read?.marketId === marketId ? read.depth : undefined;
}

/**
 * The engine's quote for trading `sharesMicro` (negative sells) of one
 * outcome, or `null` while there is none for exactly this order. Re-quoted,
 * debounced, whenever the order changes or `board` does: pass the polled
 * outcomes, which change on every poll, to keep the quote fresh.
 */
export function useQuote(
  marketId: string,
  outcome: OutcomeLabel,
  sharesMicro: bigint | null,
  board: unknown,
): QuoteJson | null {
  const [quote, setQuote] = useState<{ key: string; q: QuoteJson } | null>(null);
  const key = `${outcome}:${sharesMicro}`;
  const boardKey = JSON.stringify(board);

  useEffect(() => {
    if (sharesMicro === null) return;
    const ctl = new AbortController();
    const t = setTimeout(async () => {
      const res = await fetch(`/api/v1/markets/${marketId}/quote`, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ outcome, sharesMicro: sharesMicro.toString() }),
        signal: ctl.signal,
      }).catch(() => null);
      if (res?.ok) setQuote({ key, q: await res.json() });
    }, 200);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [key, boardKey, marketId, outcome, sharesMicro]);

  return sharesMicro !== null && quote?.key === key ? quote.q : null;
}
