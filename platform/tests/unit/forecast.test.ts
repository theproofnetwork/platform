import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { expectedShiftDays, forecast, forecastLabel, incoherent, isotonic } from '@/lib/forecast';
import { costToTrade, prices } from '@/lib/lmsr';
import { betToPrice, expectedGain, logit, priceAfterSpend } from '@/lib/lmsr-curve';

const DAY = 86_400_000;

describe('I77-AC3: the expected solve date (𝔼) of a problem’s markets', () => {
  it('is the mean of the piecewise-linear distribution, given a solve by the last due date', () => {
    // From now (0) to day 10 the mass is 0.2, from 10 to 20 it is 0.4: E = (0.2·5 + 0.4·15) / 0.6.
    const f = forecast(
      [
        { at: 20 * DAY, price: 0.6 },
        { at: 10 * DAY, price: 0.2 },
      ],
      0,
    )!;
    expect(f.expected! / DAY).toBeCloseTo((0.2 * 5 + 0.4 * 15) / 0.6, 9);
    expect(f.solvedByLast).toBeCloseTo(0.6, 12);
    expect(f.monotone).toBe(true);
  });

  it('fits non-decreasing prices first (pool adjacent violators), so a dip cannot give negative mass', () => {
    const f = forecast(
      [
        { at: 10 * DAY, price: 0.5 },
        { at: 20 * DAY, price: 0.3 },
        { at: 30 * DAY, price: 0.9 },
      ],
      0,
    )!;
    expect(f.monotone).toBe(false);
    expect(f.curve.map((p) => p.price)).toEqual([0.4, 0.4, 0.9]);
    // All of 0.4 on (0, 10], none on (10, 20], 0.5 on (20, 30].
    expect(f.expected! / DAY).toBeCloseTo((0.4 * 5 + 0.5 * 25) / 0.9, 9);
  });

  it('leaves out due dates already past, and is undefined without mass', () => {
    expect(forecast([{ at: -DAY, price: 0.5 }], 0)).toBeNull();
    expect(forecast([{ at: DAY, price: 0 }], 0)!.expected).toBeNull();
  });

  it('always lies between now and the last due date', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            at: fc.integer({ min: 1, max: 10_000 }),
            price: fc.double({ min: 0.001, max: 0.999, noNaN: true }),
          }),
          {
            minLength: 1,
            maxLength: 12,
          },
        ),
        (pts) => {
          const f = forecast(pts, 0)!;
          const last = Math.max(...pts.map((p) => p.at));
          expect(f.expected!).toBeGreaterThanOrEqual(0);
          expect(f.expected!).toBeLessThanOrEqual(last + 1e-6);
          for (let i = 1; i < f.curve.length; i++)
            expect(f.curve[i].price).toBeGreaterThanOrEqual(f.curve[i - 1].price);
        },
      ),
    );
  });

  it('its change is in whole days, later positive', () => {
    const now = forecast([{ at: 20 * DAY, price: 0.5 }], 0);
    const then = forecast([{ at: 10 * DAY, price: 0.5 }], 0);
    expect(expectedShiftDays(now, then)).toBe(5);
    expect(expectedShiftDays(now, null)).toBeNull();
  });

  it('F-386: weights each market by its b, so a price in a deeper market counts for more', () => {
    // A dip: day 10 says 0.6, day 20 says 0.4. Equal b pools them to 0.5; with 3 : 1 the pool is (3·0.6 + 0.4) / 4.
    const dip = (a: number | undefined, b: number | undefined) => [
      { at: 10 * DAY, price: 0.6, weight: a },
      { at: 20 * DAY, price: 0.4, weight: b },
    ];
    expect(forecast(dip(undefined, undefined), 0)!.curve.map((p) => p.price)).toEqual([0.5, 0.5]);
    expect(forecast(dip(144, 144), 0)!.curve.map((p) => p.price)).toEqual([0.5, 0.5]);
    expect(forecast(dip(432, 144), 0)!.curve[0].price).toBeCloseTo(0.55, 12);
    expect(forecast(dip(144, 432), 0)!.curve[0].price).toBeCloseTo(0.45, 12);
    // Only the ratio counts, and a weight that is not a positive number is read as 1.
    expect(forecast(dip(3, 1), 0)!.curve[0].price).toBeCloseTo(0.55, 12);
    expect(forecast(dip(0, NaN), 0)!.curve[0].price).toBe(0.5);
    // A market that already rises with its due date is not pooled, whatever its weight.
    const rising = forecast(
      [
        { at: 10 * DAY, price: 0.2, weight: 1000 },
        { at: 20 * DAY, price: 0.6, weight: 1 },
      ],
      0,
    )!;
    expect(rising.curve.map((p) => p.price)).toEqual([0.2, 0.6]);
    expect(rising.monotone).toBe(true);
  });

  it('isotonic regression is the identity on sorted input and preserves the mean', () => {
    expect(isotonic([0.1, 0.2, 0.3])).toEqual([0.1, 0.2, 0.3]);
    const ys = [0.9, 0.1, 0.5, 0.2];
    const fit = isotonic(ys);
    expect(fit.reduce((a, b) => a + b)).toBeCloseTo(
      ys.reduce((a, b) => a + b),
      12,
    );
  });
});

describe('I77-AC4: a belief becomes the bets that move each market to it, and back', () => {
  const b = 700;

  it('the bet to a price costs what the LMSR charges and leaves exactly that price', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        (p, q) => {
          fc.pre(Math.abs(p - q) > 1e-6);
          const bet = betToPrice(p, q, b)!;
          // A board with YES price p: shares (b·logit p, 0).
          const board = [b * logit(p), 0];
          const idx = bet.side === 'yes' ? 0 : 1;
          expect(costToTrade(board, idx, bet.shares, b)).toBeCloseTo(bet.cost, 6);
          const after = board.slice();
          after[idx] += bet.shares;
          expect(prices(after, b)[0]).toBeCloseTo(q, 9);
          // Bets → belief: spending that cost lands on the same price.
          expect(priceAfterSpend(p, bet.side, bet.cost, b)!).toBeCloseTo(q, 9);
        },
      ),
    );
  });

  it('matches the mockup: +300 on YES at 31% with b ≈ 702 moves it to 55% and pays ≈ 700', () => {
    const b2 = 300 / Math.log(0.69 / 0.45);
    const q = priceAfterSpend(0.31, 'yes', 300, b2)!;
    expect(q).toBeCloseTo(0.55, 9);
    expect(betToPrice(0.31, q, b2)!.shares).toBeCloseTo(b2 * (logit(0.55) - logit(0.31)), 6);
  });

  it('the expected gain of trading to one’s belief is b·KL, never negative, zero at the price', () => {
    expect(expectedGain(0.4, 0.4, b)).toBeCloseTo(0, 12);
    fc.assert(
      fc.property(
        fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        (pi, p) => {
          const bet = betToPrice(p, pi, b);
          const gain = expectedGain(pi, p, b);
          expect(gain).toBeGreaterThanOrEqual(-1e-9);
          if (bet) {
            const ev = (bet.side === 'yes' ? pi : 1 - pi) * bet.shares - bet.cost;
            expect(ev).toBeCloseTo(gain, 6);
          }
        },
      ),
    );
  });

  it('a belief that falls with a later due date is incoherent', () => {
    expect(incoherent([0.1, 0.5, 0.2])).toBe(true);
    expect(incoherent([0.1, 0.1, 0.2])).toBe(false);
  });
});

it('disambiguates challenge titles and verifier release names in forecast choices', () => {
  const a = { challenge: { title: 'Theorem', slug: 'first' }, verifier: { name: 'Lean', slug: 'lean-a' } };
  const b = { ...a, challenge: { ...a.challenge, slug: 'second' } };
  const c = { ...a, verifier: { ...a.verifier, slug: 'lean-b' } };
  expect(forecastLabel(a, [a])).toBe('Theorem · Lean');
  expect(forecastLabel(a, [a, b])).toBe('Theorem (first) · Lean');
  expect(forecastLabel(a, [a, c])).toBe('Theorem · Lean (lean-a)');
});
