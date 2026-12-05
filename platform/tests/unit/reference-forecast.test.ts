import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { challengeForecasts, type CardJson, type CardMarket } from '@/lib/cards';
import { forecast, type Point } from '@/lib/forecast';
import { weightOf } from '@/lib/maker-ui';
import { depthWeight } from '@/lib/reference-price';

/**
 * Issue #219, step 9 of `specs/market-maker.md` (section 7): the forecast weighs each market by its depth. With no
 * depth information, or none but the maker's (the LMSR, and a book with no resting order), the weights are the maker's
 * size as before, so the forecast is exactly what it was; resting depth makes a market count for more, and a market
 * with nothing standing in it for next to nothing.
 */

const DAY = 86_400_000;
const B = 144_270_000;

const makerArb = fc.constantFrom('lmsr', 'book');
const bArb = fc.double({ min: 1e6, max: 1e9, noNaN: true });
const marketArb = fc.record({
  at: fc.integer({ min: 1, max: 400 }).map((d) => d * DAY),
  price: fc.double({ min: 0.01, max: 0.99, noNaN: true }),
  maker: makerArb,
  b: bArb,
});

describe('F-219-refprice-forecast: the forecast weighs a market by its depth', () => {
  it('with no depth information, or the maker’s alone, the forecast is exactly what it was', () => {
    fc.assert(
      fc.property(fc.array(marketArb, { minLength: 1, maxLength: 8 }), (markets) => {
        const as = (weight: (m: (typeof markets)[number]) => number): Point[] =>
          markets.map((m) => ({ at: m.at, price: m.price, weight: weight(m) }));
        const before = forecast(
          as((m) => weightOf(m)),
          0,
        );
        // No snapshot, a missing one, and a snapshot of a market with no resting order: the maker's own `b`.
        expect(
          forecast(
            as((m) => weightOf(m, null)),
            0,
          ),
        ).toEqual(before);
        expect(
          forecast(
            as((m) => weightOf(m, undefined)),
            0,
          ),
        ).toEqual(before);
        expect(
          forecast(
            as((m) => weightOf(m, { makerDepth: m.b, realDepth: 0 })),
            0,
          ),
        ).toEqual(before);
      }),
    );
  });

  it('the weight of a market with a snapshot is its maker’s depth and its resting depth, added', () => {
    fc.assert(
      fc.property(makerArb, bArb, fc.double({ min: 0, max: 1e9, noNaN: true }), (maker, b, real) => {
        expect(weightOf({ maker, b }, { makerDepth: b, realDepth: real })).toBe(depthWeight(b, real));
        expect(weightOf({ maker, b }, { makerDepth: b, realDepth: real })).toBe(b + real);
      }),
    );
  });

  it('more resting depth in a market pulls the pooled fit toward its price, never away', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.3, max: 0.9, noNaN: true }),
        fc.double({ min: 0.05, max: 0.29, noNaN: true }),
        fc.double({ min: 0, max: 5e8, noNaN: true }),
        fc.double({ min: 0, max: 5e8, noNaN: true }),
        (high, low, real, more) => {
          // A dip: the earlier due date says `high`, the later one `low`, so the fit pools them.
          const pooled = (first: number, second: number) =>
            forecast(
              [
                {
                  at: 10 * DAY,
                  price: high,
                  weight: weightOf({ maker: 'book', b: B }, { makerDepth: B, realDepth: first }),
                },
                {
                  at: 20 * DAY,
                  price: low,
                  weight: weightOf({ maker: 'book', b: B }, { makerDepth: B, realDepth: second }),
                },
              ],
              0,
            )!.curve[0].price;
          // Depth in the earlier market raises the pool toward its price, in the later one lowers it toward its own.
          expect(pooled(real + more, 0)).toBeGreaterThanOrEqual(pooled(real, 0) - 1e-12);
          expect(pooled(0, real + more)).toBeLessThanOrEqual(pooled(0, real) + 1e-12);
          // And the pool stays between the two prices.
          expect(pooled(real, more)).toBeGreaterThanOrEqual(low - 1e-12);
          expect(pooled(real, more)).toBeLessThanOrEqual(high + 1e-12);
        },
      ),
    );
  });

  it('a thin or empty book weighs less than a deep one, and prices that already rise are not pooled whatever they weigh', () => {
    // A faded maker (depth 0) with nothing resting weighs one micro-share: the deep market's price stands.
    const thin = weightOf({ maker: 'book', b: B }, { makerDepth: 0, realDepth: 0 });
    const deep = weightOf({ maker: 'book', b: B }, { makerDepth: B, realDepth: 0 });
    expect(thin).toBeLessThan(deep);
    expect(thin).toBeGreaterThan(0);
    const dip = (a: number, b: number) =>
      forecast(
        [
          { at: 10 * DAY, price: 0.6, weight: a },
          { at: 20 * DAY, price: 0.4, weight: b },
        ],
        0,
      )!.curve[0].price;
    expect(dip(deep, thin)).toBeCloseTo(0.6, 6);
    expect(dip(thin, deep)).toBeCloseTo(0.4, 6);
    expect(dip(thin, thin)).toBe(0.5);
    const rising = forecast(
      [
        { at: 10 * DAY, price: 0.2, weight: thin },
        { at: 20 * DAY, price: 0.6, weight: deep },
      ],
      0,
    )!;
    expect(rising.curve.map((p) => p.price)).toEqual([0.2, 0.6]);
  });

  it('the cards’ forecast reads the snapshot’s depth: without one it is the maker’s size, as before', () => {
    const market = (id: string, due: number, yes: number, depth: CardMarket['depth']): CardMarket => ({
      id,
      slug: id,
      label: id,
      dueAt: new Date(due).toISOString(),
      status: 'open',
      resolvedOutcome: null,
      yes,
      maker: 'book',
      b: B,
      depth,
      yesDayAgo: null,
      volumeMicro: '0',
      history: [],
    });
    const now = Date.parse('2026-12-04T00:00:00Z');
    const card = (a: CardMarket['depth'], b: CardMarket['depth']): CardJson => ({
      problem: { id: 'p', number: 1, slug: 'p', title: 'P' },
      verifier: { slug: 'v', name: 'V', repoUrl: '', commit: '', folder: '', official: true, versions: {} },
      markets: [market('a', now + 10 * DAY, 0.6, a), market('b', now + 20 * DAY, 0.4, b)],
      focus: 'a',
      now: new Date(now).toISOString(),
    });
    const fit = (a: CardMarket['depth'], b: CardMarket['depth']) => challengeForecasts(card(a, b)).now!.curve[0].price;
    const equal = fit(undefined, undefined);
    expect(equal).toBeCloseTo(0.5, 12);
    expect(fit(null, null)).toBe(equal);
    expect(fit({ makerDepth: B, realDepth: 0 }, { makerDepth: B, realDepth: 0 })).toBe(equal);
    expect(fit({ makerDepth: B, realDepth: 3 * B }, { makerDepth: B, realDepth: 0 })).toBeCloseTo(
      (4 * 0.6 + 0.4) / 5,
      12,
    );
  });
});
