import { describe, expect, it } from 'vitest';
import { dueDateHistory, type FillJson, type MarketJson } from '@/components/market-types';

const t = (h: number) => new Date(Date.UTC(2026, 10, 1, h)).toISOString();

function market(id: string, over: Partial<MarketJson> = {}): MarketJson {
  return {
    id,
    slug: id,
    url: `http://test.local/problems/p?market=${id}`,
    kind: 'solved_by',
    problem: { id: 'p', number: 100, slug: 'p', title: 'P', url: 'http://test.local/problems/100', tags: [] },
    label: 'by 11 Nov 2026',
    question: 'P solved by 11 Nov 2026?',
    status: 'open',
    creatorBanned: false,
    challenge: {
      id: 'c',
      slug: 'c',
      title: 'C',
      creatorBanned: false,
      description: null,
      sourceUrl: null,
      locator: { git: null, params: {} },
      snapshot: null,
      sources: null,
      createdAt: '2026-10-01T09:00:00.000Z',
    },
    verifier: {
      id: 'v',
      slug: 'lean',
      name: 'Lean',
      locator: {
        git: { repoUrl: 'https://github.com/o/r', commit: '0'.repeat(40), sha256: '0'.repeat(64) },
        folder: 'v',
        image: 'i@sha256:' + '0'.repeat(64),
      },
      official: true,
      versions: {},
    },
    dueAt: t(100),
    maker: 'lmsr',
    b: 100,
    collateralMicro: '0',
    gifted: false,
    sponsoredCollateralMicro: '0',
    creatorFeeShareBps: 0,
    outcomes: [],
    volumeMicro: '0',
    orderCount: 0,
    lastTradeAt: null,
    resolvedOutcome: null,
    resolvedAt: null,
    solution: null,
    resubmitUntil: null,
    pause: null,
    voided: null,
    createdAt: t(0),
    ...over,
  };
}

function fill(at: number, outcome: 'yes' | 'no', before: number, after: number): FillJson {
  return {
    id: `${at}`,
    outcome,
    sharesMicro: '1',
    costMicro: '1',
    priceBefore: before,
    priceAfter: after,
    createdAt: t(at),
  };
}

describe('dueDateHistory', () => {
  it('puts every due date on one timeline, each line from its opening to its end', () => {
    const points = dueDateHistory([
      // Opened first; resolved YES at hour 5.
      {
        market: market('a', { status: 'resolved', resolvedOutcome: 'yes', resolvedAt: t(5) }),
        fills: [fill(1, 'yes', 0.5, 0.6)],
      },
      // Opened at hour 2; a NO buy moves YES from 0.5 to 0.4.
      { market: market('b', { createdAt: t(2) }), fills: [fill(3, 'no', 0.5, 0.6)] },
    ]);
    expect(points).toEqual([
      { at: t(0), prices: [0.5, null] },
      { at: t(1), prices: [0.6, null] },
      { at: t(2), prices: [0.6, 0.5] },
      { at: t(3), prices: [0.6, 0.4] },
      { at: t(5), prices: [1, 0.4] },
    ]);
  });

  it('ends a closed market at its due date, at the last price', () => {
    const points = dueDateHistory([
      { market: market('a', { status: 'closed', dueAt: t(4) }), fills: [fill(1, 'yes', 0.5, 0.7)] },
      { market: market('b'), fills: [fill(6, 'yes', 0.5, 0.55)] },
    ]);
    expect(points.map((p) => p.prices[0])).toEqual([0.5, 0.7, 0.7, null]);
    expect(points.map((p) => p.at)).toEqual([t(0), t(1), t(4), t(6)]);
  });

  it('#16 ends a voided market when it was voided, at the last price', () => {
    const points = dueDateHistory([
      {
        market: market('a', { status: 'voided', voided: { at: t(3), reason: 'broken verifier' } }),
        fills: [fill(1, 'yes', 0.5, 0.7)],
      },
      { market: market('b'), fills: [fill(6, 'yes', 0.5, 0.55)] },
    ]);
    expect(points.map((p) => p.prices[0])).toEqual([0.5, 0.7, 0.7, null]);
    expect(points.map((p) => p.at)).toEqual([t(0), t(1), t(3), t(6)]);
  });
});
