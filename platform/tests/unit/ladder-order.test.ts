import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { cost } from '@/lib/lmsr';
import {
  OPENING,
  bForCollateral,
  buildLadder,
  ladderForCollateral,
  quote as pieceQuote,
  reach,
  type Ladder,
} from '@/lib/ladder';
import { BeyondLadderError, ladderValue, ladderValueMicro, orderCostMicro, withinReach } from '@/lib/ladder-order';
import { ladderFor, ladderShadowOn } from '@/server/ladder-shadow';
import { lmsr } from '@/server/makers/lmsr';

/**
 * Issue #219, step 6 of `specs/market-maker.md` (section 9): what the ladder would charge for a real fill, from the share
 * counts alone and rounded once per order, held to the spec's claim against the LMSR on random sequences of fills: the
 * ladder's cash is at least the LMSR's after each fill. The database half (the shadow rows, the switch, a failure that
 * cannot touch the trade, the admin read) is `tests/integration/ladder-shadow.test.ts`.
 */

const NUM_RUNS = 200;
const UNIT = 1_000_000;

type Q = [bigint, bigint];

interface Fill {
  index: number;
  sell: boolean;
  /** 0 to 1: how much of the room it takes. */
  at: number;
  mode: 'small' | 'rung' | 'wide';
}

const fillsArb = (max = 30) =>
  fc.array(
    fc.record({
      index: fc.constantFrom(0, 1),
      sell: fc.boolean(),
      at: fc.double({ min: 0, max: 1, noNaN: true }),
      mode: fc.constantFrom<Fill['mode']>('small', 'rung', 'rung', 'wide', 'wide'),
    }),
    { minLength: 1, maxLength: max },
  );

/** A market of 10 to 1,000 units of collateral: `b = K / ln 2`. */
const collateralArb = fc.bigInt({ min: 10_000_000n, max: 1_000_000_000n });

/** The shares of a fill: a sale is of what the market has sold of the outcome (a trader sells at most what it holds). */
function sizeOf(ladder: Ladder, q: Q, f: Fill): bigint {
  const room = reach(ladder).up - 1n;
  const rung = ladder.up[0].size;
  const wanted =
    f.mode === 'small'
      ? 1n + BigInt(Math.floor(f.at * 5_000))
      : f.mode === 'rung'
        ? 1n + BigInt(Math.floor(f.at * Number(rung)))
        : 1n + BigInt(Math.floor((f.at * Number(room)) / 3));
  if (!f.sell) return wanted;
  const held = q[f.index];
  return -(wanted < held ? wanted : held);
}

/** The LMSR's cash for the share counts, in floats: `C(q) − C(0)`. */
const lmsrCash = (b: number, q: Q): number => cost([Number(q[0]), Number(q[1])], b) - cost([0, 0], b);

describe('F-219-shadow-order: what an order costs against a ladder, rounded once (specs/market-maker.md 3, 4)', () => {
  afterEach(() => {
    delete process.env.LADDER_SHADOW;
  });

  it('F-219-shadow-cash-at-least-lmsr: on random sequences of fills, the ladder’s cash is at least the LMSR’s after each fill, and above it by no more than the chord gap and the rounding', () => {
    fc.assert(
      fc.property(collateralArb, fillsArb(), (collateral, fills) => {
        const ladder = ladderForCollateral(collateral);
        const b = ladder.b;
        // The chord of a convex curve lies above it by at most s²/8 · max F'' ≤ s²/(32 b) over a rung of width s.
        const widest = ladder.up.reduce((m, r) => (r.size > m ? r.size : m), 0n);
        const gap = Number(widest) ** 2 / (32 * b);

        let q: Q = [0n, 0n];
        let ladderCash = 0n;
        let lmsrCash_ = 0n;
        let n = 0;
        for (const f of fills) {
          const shares = sizeOf(ladder, q, f);
          if (shares === 0n) continue;
          if (!withinReach(ladder, q, f.index, shares)) continue;
          const state = lmsr.stateOf(b, q);
          const asked = lmsr.quote(state, f.index, shares).costMicro;
          const charged = orderCostMicro(ladder, q, f.index, shares);
          q = [q[0] + (f.index === 0 ? shares : 0n), q[1] + (f.index === 1 ? shares : 0n)];
          ladderCash += charged;
          lmsrCash_ += asked;
          n += 1;

          // The spec's step 6 test: the ladder holds at least what the LMSR does, to the rounding of each order.
          const exact = lmsrCash(b, q);
          expect(Number(ladderCash), `after ${n} fills at ${q}`).toBeGreaterThanOrEqual(exact - 1e-3);
          expect(Number(ladderCash - lmsrCash_), `integer to integer, after ${n} fills at ${q}`).toBeGreaterThanOrEqual(
            -n,
          );
          expect(Number(ladderCash) - exact, `the gap after ${n} fills at ${q}`).toBeLessThanOrEqual(gap + n + 1e-3);

          // The ladder's cash is its exact chord at this position, plus the rounding of each order (up, never down).
          const value = ladderValue(ladder, q);
          expect(ladderCash * value.den, `after ${n} fills`).toBeGreaterThanOrEqual(
            value.whole * value.den + value.num,
          );
          expect(ladderCash - ladderValueMicro(ladder, q), `after ${n} fills`).toBeLessThanOrEqual(BigInt(n));
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-shadow-order: from the opening state to a knot, and from knot to knot, the ladder charges what the LMSR does, to the micro-unit', () => {
    fc.assert(
      fc.property(
        collateralArb,
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (collateral, x, y) => {
          const ladder = ladderForCollateral(collateral);
          const knots = [0n];
          let at = 0n;
          for (const rung of ladder.up) knots.push((at += rung.size));
          const from = knots[Math.floor(x * (knots.length - 1))];
          const to = knots[Math.floor(y * (knots.length - 1))];
          if (from === to) return;
          // YES from `from` to `to`, starting from a state that holds `from` net YES.
          const start: Q = [from, 0n];
          const charged = orderCostMicro(ladder, start, 0, to - from);
          const asked = lmsr.quote(lmsr.stateOf(ladder.b, start), 0, to - from).costMicro;
          // Both round up once; the integer cash at a knot is the LMSR's, so the difference of two is within a micro-unit.
          expect(Number(charged - asked)).toBeGreaterThanOrEqual(-1);
          expect(Number(charged - asked)).toBeLessThanOrEqual(1);
          if (from === 0n) expect(charged).toBe(asked);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-shadow-order: it is the per-piece price of `lib/ladder.ts` to within a micro-unit, and never below it by more than that', () => {
    fc.assert(
      fc.property(collateralArb, fillsArb(12), (collateral, fills) => {
        const ladder = ladderForCollateral(collateral);
        let q: Q = [0n, 0n];
        for (const f of fills) {
          const shares = sizeOf(ladder, q, f);
          if (shares === 0n || !withinReach(ladder, q, f.index, shares)) continue;
          const once = orderCostMicro(ladder, q, f.index, shares);
          const pieces = pieceQuote(ladder, { d: q[0] - q[1], cash: 0n }, f.index, shares).costMicro;
          // Pieces round at each end of an order and each rung boundary it crosses part-way; once, the whole is rounded
          // up. So the per-piece cost is never less, and more by the rounding of at most one more piece.
          expect(pieces - once, `${f.index} ${shares} at ${q}`).toBeGreaterThanOrEqual(0n);
          expect(pieces - once, `${f.index} ${shares} at ${q}`).toBeLessThanOrEqual(1n);
          q = [q[0] + (f.index === 0 ? shares : 0n), q[1] + (f.index === 1 ? shares : 0n)];
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-shadow-order: a round trip never profits and loses at most a micro-unit, splitting an order costs at most one more, and a closed pair is worth exactly 1', () => {
    fc.assert(
      fc.property(
        collateralArb,
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0.001, max: 1, noNaN: true }),
        fc.constantFrom(0, 1),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (collateral, held, size, index, split) => {
          const ladder = ladderForCollateral(collateral);
          const room = reach(ladder).up / 3n;
          const start: Q = [BigInt(Math.floor(held * Number(room))), BigInt(Math.floor(held * 0.4 * Number(room)))];
          const shares = 1n + BigInt(Math.floor(size * Number(room)));
          const first = orderCostMicro(ladder, start, index, shares);
          const after: Q = [start[0] + (index === 0 ? shares : 0n), start[1] + (index === 1 ? shares : 0n)];
          const back = orderCostMicro(ladder, after, index, -shares);
          expect(first + back).toBeGreaterThanOrEqual(0n);
          expect(first + back).toBeLessThanOrEqual(1n);

          const a = 1n + BigInt(Math.floor(split * Number(shares - 1n)));
          const one = orderCostMicro(ladder, start, index, a);
          const mid: Q = [start[0] + (index === 0 ? a : 0n), start[1] + (index === 1 ? a : 0n)];
          const two = orderCostMicro(ladder, mid, index, shares - a);
          expect(one + two - first).toBeGreaterThanOrEqual(0n);
          expect(one + two - first).toBeLessThanOrEqual(1n);

          // A YES and NO pair is worth exactly 1: closing t of each lowers the value by t, to the micro-unit.
          const pair = start[0] < start[1] ? start[0] : start[1];
          if (pair > 0n) {
            const less: Q = [start[0] - pair, start[1] - pair];
            const v = ladderValue(ladder, start);
            const w = ladderValue(ladder, less);
            expect([w.whole, w.num, w.den]).toEqual([v.whole - pair, v.num, v.den]);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-shadow-order: the opening state holds nothing, an order past the last rung throws, and `withinReach` says where', () => {
    const ladder = ladderForCollateral(100_000_000n);
    expect(ladderValue(ladder, [0n, 0n])).toMatchObject({ whole: 0n, num: 0n });
    expect(ladderValueMicro(ladder, [7n * 10n ** 6n, 7n * 10n ** 6n])).toBe(7n * 10n ** 6n);
    const { up, down } = reach(ladder);
    expect(down).toBe(up);
    // To the last knot exactly is within reach; one micro-share more is not, on either side, for either outcome.
    expect(withinReach(ladder, [0n, 0n], 0, up)).toBe(true);
    expect(withinReach(ladder, [0n, 0n], 0, up + 1n)).toBe(false);
    expect(withinReach(ladder, [0n, 0n], 1, up + 1n)).toBe(false);
    expect(withinReach(ladder, [up, 5n], 1, -1n)).toBe(true);
    expect(() => orderCostMicro(ladder, [0n, 0n], 0, up)).not.toThrow();
    expect(() => orderCostMicro(ladder, [0n, 0n], 0, up + 1n)).toThrow(BeyondLadderError);
    expect(() => orderCostMicro(ladder, [0n, 0n], 1, up + 1n)).toThrow(BeyondLadderError);
    // A position already past the last rung cannot be priced either, even by an order that comes back inside.
    expect(() => orderCostMicro(ladder, [up + 5n, 0n], 0, -10n)).toThrow(BeyondLadderError);
    expect(() => orderCostMicro(ladder, [0n, 0n], 2, 1n)).toThrow(RangeError);
    // The up and down sides are priced by their own rungs: a ladder with one side cut cannot take the order.
    const cut = { ...ladder, down: ladder.down.slice(0, 3) };
    expect(withinReach(cut, [0n, 0n], 1, reach(cut).down + 1n)).toBe(false);
    expect(() => orderCostMicro(cut, [0n, 0n], 1, up)).toThrow(BeyondLadderError);
    expect(() => orderCostMicro(cut, [0n, 0n], 0, up)).not.toThrow();
  });

  it('F-219-shadow-order: a trade of the opening state costs what the LMSR charges for it, golden numbers for K = 100 (the spec’s middle rung: 5.77 shares for 2.91)', () => {
    const ladder = buildLadder(bForCollateral(100_000_000n));
    const rung = ladder.up[0];
    expect(orderCostMicro(ladder, [0n, 0n], 0, rung.size)).toBe(rung.cost);
    expect(orderCostMicro(ladder, [0n, 0n], 1, rung.size)).toBe(rung.cost);
    // Buy a rung of YES, then buy it back with NO: the NO costs what is left of the pair, the rung's size less its cost.
    expect(orderCostMicro(ladder, [rung.size, 0n], 1, rung.size)).toBe(rung.size - rung.cost);
    // 60 YES from the start: a chord price within 0.13 of the LMSR’s 33.096939 (maker-parity.test.ts).
    const sixty = orderCostMicro(ladder, [0n, 0n], 0, 60n * 10n ** 6n);
    expect(Number(sixty) / UNIT).toBeGreaterThan(33.096939);
    expect(Number(sixty) / UNIT).toBeLessThan(33.096939 + 0.13);
    expect(OPENING.cash).toBe(0n);
  });

  it('F-219-shadow-switch: LADDER_SHADOW=1 or 0 decides; unset it is on outside production and off in production', () => {
    const was = process.env.NODE_ENV;
    try {
      for (const on of ['1', 'true', 'on', ' 1 ', 'TRUE']) {
        process.env.LADDER_SHADOW = on;
        expect(ladderShadowOn(), on).toBe(true);
      }
      for (const off of ['0', 'false', 'off', ' 0 ', 'OFF']) {
        process.env.LADDER_SHADOW = off;
        expect(ladderShadowOn(), off).toBe(false);
      }
      delete process.env.LADDER_SHADOW;
      expect(ladderShadowOn()).toBe(true);
      (process.env as Record<string, string>).NODE_ENV = 'production';
      expect(ladderShadowOn()).toBe(false);
      process.env.LADDER_SHADOW = '1';
      expect(ladderShadowOn()).toBe(true);
      // Anything else is not a decision: the default stands.
      process.env.LADDER_SHADOW = 'maybe';
      expect(ladderShadowOn()).toBe(false);
      (process.env as Record<string, string>).NODE_ENV = 'development';
      expect(ladderShadowOn()).toBe(true);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = was;
    }
  });

  it('F-219-shadow-hash: a market’s ladder is built once per b, and its fingerprint changes with any rung', () => {
    const a = ladderFor(144_269_504.08889633);
    expect(ladderFor(144_269_504.08889633)).toBe(a);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(ladderFor(288_539_008.17779267).hash).not.toBe(a.hash);
    // Golden: if the maths of `buildLadder` (or the hash) ever changes under the same `b`, rows stored before are not comparable.
    expect(a.ladder).toEqual(buildLadder(144_269_504.08889633));
    expect(a.ladder.up[0]).toEqual({ size: 5_771_550n, cost: 2_914_635n });
  });
});
