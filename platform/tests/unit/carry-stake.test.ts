import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MarketJson } from '@/components/market-types';
import { carriedStakes, MAX_CARRIED, MAX_CARRIED_MICRO, stakeParams } from '@/lib/carry-stake';
import { authHref, returnHere, safeReturnTo } from '@/lib/return-to';
import type { Stage } from '@/lib/staging';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => '/problems/100',
}));
const { TradingWidget } = await import('@/app/problems/[slug]/TradingWidget');

function market(id: string, slug: string, status: MarketJson['status'] = 'open'): MarketJson {
  return {
    id,
    slug,
    url: `http://test.local/problems/100?market=${slug}`,
    kind: 'solved_by',
    problem: {
      id: 'p',
      number: 100,
      slug: 'collatz',
      title: 'Collatz',
      url: 'http://test.local/problems/100',
      tags: [],
    },
    label: 'by 31 Jan 2027',
    question: 'Collatz solved by 31 Jan 2027?',
    status,
    creatorBanned: false,
    challenge: {
      id: 'c',
      slug: 'collatz',
      title: 'Collatz',
      creatorBanned: false,
      sourceUrl: null,
      locator: { git: null, params: {} },
      snapshot: null,
      sources: null,
      createdAt: '2026-10-01T09:00:00Z',
    },
    verifier: {
      id: 'v',
      slug: 'lean',
      name: 'Lean 4',
      locator: {
        git: { repoUrl: 'https://github.com/o/verifiers', commit: 'b'.repeat(40), sha256: 'e'.repeat(64) },
        folder: 'verifiers/lean',
        image: 'img',
      },
      official: true,
      versions: {},
    },
    dueAt: '2027-01-31T23:59:59.000Z',
    maker: 'lmsr',
    b: 144269504,
    collateralMicro: '100000000',
    gifted: false,
    sponsoredCollateralMicro: '0',
    creatorFeeShareBps: 0,
    outcomes: [
      { id: `${id}-y`, label: 'yes', sharesMicro: '0', price: 0.4 },
      { id: `${id}-n`, label: 'no', sharesMicro: '0', price: 0.6 },
    ],
    volumeMicro: '0',
    orderCount: 0,
    lastTradeAt: null,
    resolvedOutcome: null,
    resolvedAt: null,
    solution: null,
    resubmitUntil: null,
    createdAt: '2026-11-01T10:00:00.000Z',
  };
}

const A = market('aaaaaaaa-0000-0000-0000-000000000001', 'collatz-2027');
const B = market('bbbbbbbb-0000-0000-0000-000000000002', 'collatz-2030');
const SHUT = market('cccccccc-0000-0000-0000-000000000003', 'collatz-2026', 'resolved');
const MARKETS = [A, B, SHUT];

const stage = (marketId: string, side: 'yes' | 'no', amountMicro: number): Stage => ({ marketId, side, amountMicro });

// The address sign-in returns to from the problem page, as `SignInLink` builds it.
const back = (params: Record<string, string | null>) => returnHere('/problems/100', params);

describe('I92: the trade box’s return address after sign-in', () => {
  it('carries the picked market and each staged trade, buys and sales', () => {
    const path = back(stakeParams(MARKETS, A.id, [stage(A.id, 'yes', 50_000_000)]));
    expect(path).toBe('/problems/100?market=collatz-2027&stake=collatz-2027%3Ayes%3A50');
    const two = stakeParams(MARKETS, null, [stage(A.id, 'no', 12_500_000), stage(B.id, 'yes', -10_000)]);
    expect(two).toEqual({ market: null, stake: 'collatz-2027:no:12.5,collatz-2030:yes:-0.01' });
  });

  it('leaves out closed markets and amounts out of bounds', () => {
    const none = stakeParams(MARKETS, null, [
      stage(SHUT.id, 'yes', 5_000_000),
      stage(B.id, 'yes', MAX_CARRIED_MICRO + 10_000),
      stage(B.id, 'no', -MAX_CARRIED_MICRO - 10_000),
      stage('unknown', 'yes', 5_000_000),
    ]);
    expect(none).toEqual({ market: null, stake: null });
    expect(back(none)).toBe('/problems/100');
  });

  it('survives sign-in’s own check, and comes back the same', () => {
    const path = back(stakeParams(MARKETS, A.id, [stage(A.id, 'yes', 50_000_000)]));
    const href = authHref('/sign-in', path);
    const next = new URL(href, 'http://x').searchParams.get('next');
    expect(safeReturnTo(next)).toBe(path);
    const again = new URL(safeReturnTo(next), 'http://x').searchParams.get('stake');
    expect(carriedStakes(again, MARKETS)).toEqual([stage(A.id, 'yes', 50_000_000)]);
  });

  it('stays short enough for sign-in to take it, dropping stages rather than the whole return', () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      market(`dddddddd-0000-0000-0000-${String(i).padStart(12, '0')}`, `m${i}-${'x'.repeat(50)}`),
    );
    const path = back(
      stakeParams(
        many,
        null,
        many.map((m) => stage(m.id, 'yes', 999_999_990_000)),
      ),
    );
    expect(path.length).toBeLessThan(2000);
    expect(safeReturnTo(path)).toBe(path);
    expect(carriedStakes(new URL(path, 'http://x').searchParams.get('stake'), many).length).toBeGreaterThan(0);
  });
});

describe('I92: a carried sale comes back only if the account holds the shares', () => {
  const holding = (sharesMicro: string, outcome: 'yes' | 'no' = 'yes') => [{ marketId: A.id, outcome, sharesMicro }];

  it('keeps a sale the position covers', () => {
    expect(carriedStakes('collatz-2027:yes:-5', MARKETS, holding('100000000'))).toEqual([
      stage(A.id, 'yes', -5_000_000),
    ]);
  });

  it('drops a sale of more than is held, of the other side, or with nothing held (signed out)', () => {
    expect(carriedStakes('collatz-2027:yes:-5', MARKETS, holding('1000000'))).toEqual([]);
    expect(carriedStakes('collatz-2027:yes:-5', MARKETS, holding('100000000', 'no'))).toEqual([]);
    expect(carriedStakes('collatz-2027:yes:-5', MARKETS)).toEqual([]);
  });

  it('drops a sale larger than the market can pay', () => {
    expect(carriedStakes('collatz-2027:yes:-999999', MARKETS, holding('999999999999999'))).toEqual([]);
  });
});

describe('I92: a carried stake is checked before it fills the box', () => {
  it('reads good stages', () => {
    expect(carriedStakes('collatz-2027:yes:50,collatz-2030:no:0.25', MARKETS)).toEqual([
      stage(A.id, 'yes', 50_000_000),
      stage(B.id, 'no', 250_000),
    ]);
  });

  it.each([
    ['collatz-2027:maybe:50'],
    ['collatz-2027:YES:50'],
    ['collatz-2027:yes:-50'],
    ['collatz-2027:yes:0'],
    ['collatz-2027:yes:0.001'],
    ['collatz-2027:yes:1e3'],
    ['collatz-2027:yes:Infinity'],
    ['collatz-2027:yes:NaN'],
    ['collatz-2027:yes:+50'],
    ['collatz-2027:yes: 50'],
    ['collatz-2027:yes:50:extra'],
    ['collatz-2027:yes'],
    ['collatz-2027:yes:99999999'],
    [`collatz-2027:yes:${MAX_CARRIED_MICRO / 1e6 + 1}`],
    ['collatz-2026:yes:50'], // resolved
    ['nope:yes:50'], // not this problem's
    ['<script>:yes:50'],
    [''],
    ['x'.repeat(2001)],
  ])('drops %j', (raw) => {
    expect(carriedStakes(raw, MARKETS)).toEqual([]);
  });

  it('drops the bad entries and keeps the good ones, one per market, at most MAX_CARRIED', () => {
    expect(carriedStakes('nope:yes:5,collatz-2027:yes:5,collatz-2027:no:9', MARKETS)).toEqual([
      stage(A.id, 'yes', 5_000_000),
    ]);
    const tail = `${Array(MAX_CARRIED).fill('nope:yes:1').join(',')},collatz-2027:yes:5`;
    expect(carriedStakes(tail, MARKETS)).toEqual([]);
  });

  it('takes the first of a repeated parameter and nothing that is not a string', () => {
    expect(carriedStakes(['collatz-2027:yes:5', 'collatz-2030:yes:5'], MARKETS)).toEqual([
      stage(A.id, 'yes', 5_000_000),
    ]);
    expect(carriedStakes(undefined, MARKETS)).toEqual([]);
    expect(carriedStakes(null, MARKETS)).toEqual([]);
  });

  it('refuses a return address on another site, whatever it carries', () => {
    for (const foreign of [
      'https://evil.example/problems/100?stake=collatz-2027:yes:50',
      '//evil.example/problems/100?stake=collatz-2027:yes:50',
      '/\\evil.example/?stake=collatz-2027:yes:50',
    ]) {
      expect(safeReturnTo(foreign)).toBe('/');
      expect(authHref('/sign-in', foreign)).toBe('/sign-in');
    }
  });
});

describe('I92: the trade box comes back filled in after sign-in', () => {
  const props = {
    markets: MARKETS,
    now: Date.parse('2026-12-01T00:00:00Z'),
    colorOf: () => '#000',
    focusId: null,
    onPick: () => {},
    onHover: () => {},
    positions: [],
    onFilled: () => {},
  };

  it('opens with the carried side and stake, for Bet to place', () => {
    const html = renderToStaticMarkup(
      createElement(TradingWidget, {
        ...props,
        pickedId: A.id,
        signedIn: true,
        carried: 'collatz-2027:no:50,collatz-2030:yes:20',
      }),
    );
    expect(html).toContain('value="+50"');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>No</);
    expect(html).toMatch(/role="radio" aria-checked="false"[^>]*>Yes</);
    expect(html).toContain('total 70\u00a0$𝕚');
    // Filled in, not placed: Bet is there to press, and enabled.
    expect(html).toMatch(/<button(?![^>]*disabled="")[^>]*>Bet<\/button>/);
  });

  it('opens empty when what is carried does not check out', () => {
    const html = renderToStaticMarkup(
      createElement(TradingWidget, { ...props, pickedId: A.id, signedIn: true, carried: 'collatz-2027:yes:-50' }),
    );
    expect(html).not.toContain('value="-50"');
    expect(html).toContain('total 0\u00a0$𝕚');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Bet<\/button>/);
  });

  it('signed out, "Sign in to bet" and "Sign up" go back with the stake', () => {
    const html = renderToStaticMarkup(
      createElement(TradingWidget, { ...props, pickedId: A.id, signedIn: false, carried: 'collatz-2027:yes:50' }),
    );
    const next = encodeURIComponent('/problems/100?market=collatz-2027&stake=collatz-2027%3Ayes%3A50');
    expect(html).toContain(`href="/sign-in?next=${next}"`);
    expect(html).toContain(`href="/sign-up?next=${next}"`);
  });
});
