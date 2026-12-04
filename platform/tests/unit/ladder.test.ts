import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { cost, costToTrade } from '@/lib/lmsr';
import { costToMicro } from '@/lib/money';
import {
  OPENING,
  askReserveMicro,
  bForCollateral,
  buildLadder,
  capacity,
  filledOf,
  knotPositions,
  ladderForCollateral,
  lossMicro,
  maxLossMicro,
  pairRoundTripCost,
  quote,
  reach,
  reserveBruteForce,
  reserveMicro,
  roundTripCost,
  rungPrice,
  withdrawRung,
  yesPrices,
  type Ladder,
  type LadderOptions,
  type LadderState,
  type Rung,
  type Side,
} from '@/lib/ladder';

/**
 * Issue #219, step 5 of `specs/market-maker.md` (section 9): the ladder as a pure module, and the bridge from the LMSR
 * as a property test. The lemma of section 3 says a ladder of rungs priced from the curve has the LMSR's cash at every
 * knot, at least it in between, so a loss of at most `b·ln 2`. Here that is checked in integers, on random ladders and
 * random sequences of orders, against `lib/lmsr.ts` (which the module itself does not import) and against an exact
 * rational model of the chord written in this file.
 *
 * What the tests hold the module to, besides the lemma: every fill is rounded in the maker's favour (an order costs at
 * least, and pays at most, the exact chord price), so a round trip never profits; the reserve is the brute-force
 * worst case and covers every future loss; withdrawing an unfilled rung never raises it.
 */

const NUM_RUNS = 150;

const abs = (x: bigint): bigint => (x < 0n ? -x : x);
const smaller = (x: bigint, y: bigint): bigint => (x < y ? x : y);

/** The step and cut of a ladder: 1% to 99% is the spec's; the others vary the number and size of the rungs. */
const optionSets: LadderOptions[] = [
  { step: 0.01, top: 0.99 },
  { step: 0.01, top: 0.99 },
  { step: 0.02, top: 0.98 },
  { step: 0.05, top: 0.95 },
  { step: 0.1, top: 0.9 },
  { step: 0.005, top: 0.99 },
];

/** A market of 1 to 1,000 units of collateral (`b = K / ln 2`), with one of the option sets. */
const ladderArb = fc
  .record({ collateral: fc.bigInt({ min: 1_000_000n, max: 1_000_000_000n }), options: fc.constantFrom(...optionSets) })
  .map(({ collateral, options }) => ({ ladder: ladderForCollateral(collateral, options), options }));

/** A tiny market (`b` of a few hundred micro-units), small enough to walk every micro-share of its reach. */
const tinyLadderArb = fc
  .record({
    b: fc.integer({ min: 60, max: 400 }),
    options: fc.constantFrom<LadderOptions>(
      { step: 0.1, top: 0.9 },
      { step: 0.05, top: 0.95 },
      { step: 0.05, top: 0.9 },
    ),
  })
  .map(({ b, options }) => buildLadder(b, options));

interface Move {
  index: number;
  action: 'buy' | 'sell';
  at: number;
  mode: 'any' | 'knot' | 'small' | 'rung';
}

const movesArb = (max = 25) =>
  fc.array(
    fc.record({
      index: fc.constantFrom(0, 1),
      action: fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
      at: fc.double({ min: 0, max: 1, noNaN: true }),
      mode: fc.constantFrom<Move['mode']>('any', 'any', 'knot', 'small', 'rung'),
    }),
    { minLength: 1, maxLength: max },
  );

const knotMovesArb = fc.array(
  fc.record({
    index: fc.constantFrom(0, 1),
    action: fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
    at: fc.double({ min: 0, max: 1, noNaN: true }),
    mode: fc.constant<Move['mode']>('knot'),
  }),
  { minLength: 1, maxLength: 30 },
);

/** The number of shares a move trades from this state: 0 when there is no room for it. */
function sizeOf(ladder: Ladder, state: LadderState, m: Move): bigint {
  const room = capacity(ladder, state, m.index, m.action);
  if (room === 0n) return 0n;
  const movesUp = (m.index === 0) === (m.action === 'buy');
  if (m.mode === 'knot') {
    // Exactly to a rung boundary: whole rungs only.
    const ends = knotPositions(ladder).filter((k) => (movesUp ? k > state.d : k < state.d));
    if (ends.length === 0) return 0n;
    return abs(ends[Math.min(ends.length - 1, Math.floor(m.at * ends.length))] - state.d);
  }
  if (m.mode === 'small') return smaller(room, 1n + BigInt(Math.floor(m.at * 40)));
  if (m.mode === 'rung') return smaller(room, 1n + BigInt(Math.floor(m.at * Number(ladder.up[0].size))));
  return 1n + BigInt(Math.floor(m.at * Number(room - 1n)));
}

/** What the engine would hold after a sequence of orders: the shares of each outcome, and the maker's total cash. */
interface Model {
  state: LadderState;
  qYes: bigint;
  qNo: bigint;
  cash: bigint;
}

interface Step {
  before: Model;
  after: Model;
  index: number;
  shares: bigint;
  cost: bigint;
}

const START: Model = { state: OPENING, qYes: 0n, qNo: 0n, cash: 0n };

function play(ladder: Ladder, moves: Move[], from: Model = START): Step[] {
  const steps: Step[] = [];
  let model = from;
  for (const m of moves) {
    const n = sizeOf(ladder, model.state, m);
    if (n === 0n) continue;
    const shares = m.action === 'buy' ? n : -n;
    const q = quote(ladder, model.state, m.index, shares);
    const after: Model = {
      state: q.state,
      qYes: model.qYes + (m.index === 0 ? shares : 0n),
      qNo: model.qNo + (m.index === 1 ? shares : 0n),
      cash: model.cash + q.costMicro,
    };
    steps.push({ before: model, after, index: m.index, shares, cost: q.costMicro });
    model = after;
  }
  return steps;
}

/** A rational `n / d`, `d > 0`: the exact chord, without rounding. */
interface Frac {
  n: bigint;
  d: bigint;
}

/** The exact cash for the position `d` with pairs set aside: the chord through the knots, as a fraction. Written afresh here, by position, not by piece. */
function chord(ladder: Ladder, d: bigint): Frac {
  const rungs = d >= 0n ? ladder.up : ladder.down;
  const offset = abs(d);
  let sum = 0n;
  let start = 0n;
  for (const rung of rungs) {
    if (offset >= start + rung.size) {
      sum += rung.cost;
      start += rung.size;
    } else {
      return { n: sum * rung.size + rung.cost * (offset - start), d: rung.size };
    }
  }
  return { n: sum, d: 1n };
}

/** The LMSR's real cash for the position `d`, pairs set aside: `F(|d|) − F(0)`, in floats. */
const lmsrCash = (b: number, d: bigint): number => cost([Number(abs(d)), 0], b) - cost([0, 0], b);

/** What `costToMicro(costToTrade(...))` charges for one order from the opening state that ends at the position `d`. */
const lmsrFromOpening = (b: number, d: bigint): bigint =>
  costToMicro(costToTrade([0, 0], d >= 0n ? 0 : 1, Number(abs(d)), b));

const sum = (rungs: readonly Rung[]): bigint => rungs.reduce((s, r) => s + r.size, 0n);
const sumCost = (rungs: readonly Rung[]): bigint => rungs.reduce((s, r) => s + r.cost, 0n);

/** Every rung of both sides that holds no shares in this state, as [side, index]. */
function unfilled(ladder: Ladder, state: LadderState): [Side, number][] {
  const out: [Side, number][] = [];
  for (const side of ['up', 'down'] as const) {
    (side === 'up' ? ladder.up : ladder.down).forEach((_, i) => {
      if (filledOf(ladder, state, side, i) === 0n) out.push([side, i]);
    });
  }
  return out;
}

describe('F-219-ladder: a ladder that reproduces the LMSR at its knots (specs/market-maker.md 3, 9 step 5)', () => {
  it('F-219-ladder-build: 1% rungs for K = 100 are the spec’s (98 rungs, the middle one 5.77 shares for 2.91), priced between their knots', () => {
    const ladder = ladderForCollateral(100_000_000n);
    expect(ladder.up).toHaveLength(49);
    expect(ladder.down).toHaveLength(49);
    expect(ladder.b / 1e6).toBeCloseTo(144.2695, 3);
    expect(Number(ladder.up[0].size) / 1e6).toBeCloseTo(5.7715, 3);
    expect(Number(ladder.up[0].cost) / 1e6).toBeCloseTo(2.9146, 3);
    // The cash at the last knot is the LMSR's, b·ln((1−0.5)/(1−0.99)) (3.1, 10.2).
    const topCost = ladder.up.reduce((s, r) => s + r.cost, 0n);
    expect(Math.abs(Number(topCost) - ladder.b * Math.log(50))).toBeLessThanOrEqual(1);
    // 98 rungs, 49 each side; the reach is b·logit(0.99).
    expect(Number(reach(ladder).up) / 1e6).toBeCloseTo(144.2695 * Math.log(99), 2);
  });

  it('F-219-ladder-build: every rung is priced strictly between the two prices it spans, the sides are mirrors, and the cash at each knot follows 10.2', () => {
    fc.assert(
      fc.property(ladderArb, ({ ladder, options }) => {
        const step = options.step as number;
        expect(ladder.down).toEqual(ladder.up);
        let knot = 0n;
        let cash = 0n;
        ladder.up.forEach((rung, i) => {
          expect(rung.size).toBeGreaterThan(0n);
          expect(rung.cost).toBeGreaterThanOrEqual(0n);
          expect(rung.cost).toBeLessThanOrEqual(rung.size);
          const lower = 0.5 + i * step;
          const upper = 0.5 + (i + 1) * step;
          const price = rungPrice(rung);
          expect(price).toBeGreaterThan(lower);
          expect(price).toBeLessThan(upper);
          knot += rung.size;
          cash += rung.cost;
          // b·ln((1 − p1)/(1 − p2)) from the opening price (10.2): the integer cash is within a micro-unit or two.
          expect(Math.abs(Number(cash) - ladder.b * Math.log(0.5 / (1 - upper)))).toBeLessThan(2.5);
          // The knot is b·logit p, rounded to a micro-share.
          expect(Math.abs(Number(knot) - ladder.b * Math.log(upper / (1 - upper)))).toBeLessThanOrEqual(0.5 + 1e-3);
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-build: refuses a b so small that a rung would hold no share, and bad options', () => {
    expect(() => buildLadder(1, { step: 0.01 })).toThrow(RangeError);
    expect(() => buildLadder(0)).toThrow(RangeError);
    expect(() => buildLadder(Number.NaN)).toThrow(RangeError);
    expect(() => buildLadder(1e6, { step: 0 })).toThrow(RangeError);
    expect(() => buildLadder(1e6, { top: 0.5 })).toThrow(RangeError);
    expect(() => buildLadder(1e6, { top: 1 })).toThrow(RangeError);
    expect(() => buildLadder(1e6, { step: 0.3, top: 0.7 })).toThrow(RangeError);
  });

  it('F-219-ladder-build: b follows from the collateral and the creator pays at most it (rule 4, #386)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1_000n, max: 9_000_000_000n }), (collateral) => {
        const b = bForCollateral(collateral);
        expect(maxLossMicro(b)).toBeLessThanOrEqual(collateral);
        expect(maxLossMicro(b)).toBeGreaterThanOrEqual(collateral - 1n);
        expect(Math.abs(b - Number(collateral) / Math.LN2)).toBeLessThan(1e-6 * b + 1e-9);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('F-219-ladder-bridge: the cash is the LMSR’s at every knot and at least it between them (3.2)', () => {
  it('F-219-ladder-bridge: one order from the opening state to a knot costs what the LMSR charges, to the micro-unit, for YES and for NO', () => {
    fc.assert(
      fc.property(ladderArb, ({ ladder }) => {
        for (const knot of knotPositions(ladder)) {
          if (knot === 0n) continue;
          // A YES buy ends above the opening position, a NO buy below it.
          const index = knot > 0n ? 0 : 1;
          const q = quote(ladder, OPENING, index, abs(knot));
          expect(q.state.d).toBe(knot);
          expect(q.costMicro).toBe(lmsrFromOpening(ladder.b, knot));
          expect(q.state.cash).toBe(q.costMicro);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-bridge: a walk from knot to knot, either outcome, either way, leaves the cash at the LMSR’s integer cost at each knot', () => {
    fc.assert(
      fc.property(ladderArb, knotMovesArb, ({ ladder }, moves) => {
        for (const step of play(ladder, moves)) {
          const at = step.after.state;
          // Whole rungs are priced exactly, so the path does not matter: the cash is a function of the position alone.
          expect(at.cash).toBe(lmsrFromOpening(ladder.b, at.d));
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-bridge: from one knot to another the ladder is within a micro-unit of the LMSR’s real cost', () => {
    fc.assert(
      fc.property(
        ladderArb,
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ ladder }, x, y) => {
          const knots = knotPositions(ladder);
          const from = knots[Math.floor(x * (knots.length - 1))];
          const to = knots[Math.floor(y * (knots.length - 1))];
          if (from === to) return;
          const start: LadderState = quote(ladder, OPENING, 0, from).state;
          const q = quote(ladder, start, 0, to - from);
          const exact = costToTrade([Number(from), 0], 0, Number(to - from), ladder.b);
          expect(Math.abs(Number(q.costMicro) - exact)).toBeLessThan(1 + 1e-3);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-bridge: between knots the cash is at least the LMSR’s, and above it by at most the chord gap and the rounding', () => {
    fc.assert(
      fc.property(ladderArb, movesArb(), ({ ladder }, moves) => {
        // The chord of a convex curve over a rung of width s lies above it by at most s²/8 · max F'' ≤ s²/(32 b).
        const widest = ladder.up.reduce((m, r) => (r.size > m ? r.size : m), 0n);
        const gap = Number(widest) ** 2 / (32 * ladder.b);
        const steps = play(ladder, moves);
        steps.forEach((step, i) => {
          const at = step.after.state;
          const real = lmsrCash(ladder.b, at.d);
          expect(Number(at.cash)).toBeGreaterThanOrEqual(real - 1e-3);
          // One micro-unit for the rounded knots, up to two for each order's partial ends.
          expect(Number(at.cash) - real).toBeLessThanOrEqual(gap + 1 + 2 * (i + 1) + 1e-3);
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-bridge: the loss never exceeds the LMSR’s at the same position, and so never b·ln 2', () => {
    fc.assert(
      fc.property(ladderArb, movesArb(), ({ ladder }, moves) => {
        const bound = maxLossMicro(ladder.b);
        for (const step of play(ladder, moves)) {
          const at = step.after.state;
          // The LMSR's loss at this position is b·ln(2·price of the winner) = |d| − (F(|d|) − F(0)).
          const lmsrLoss = Number(abs(at.d)) - lmsrCash(ladder.b, at.d);
          expect(Number(lossMicro(at))).toBeLessThanOrEqual(lmsrLoss + 1e-3);
          expect(lossMicro(at)).toBeLessThanOrEqual(bound);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-bridge: the cash for a position is the cash of its shares with pairs set aside, so a pair redeems at exactly 1', () => {
    fc.assert(
      fc.property(ladderArb, movesArb(), ({ ladder }, moves) => {
        for (const step of play(ladder, moves)) {
          const { state, qYes, qNo, cash } = step.after;
          expect(state.d).toBe(qYes - qNo);
          // The maker's cash is the ladder's cash plus one unit for each pair that is out (6.2 (a)): redeeming a pair
          // takes 1 from the cash and 1 from each share count and moves neither `d` nor the ladder's cash.
          expect(cash - (qYes < qNo ? qYes : qNo)).toBe(state.cash);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('F-219-ladder-rounding: every fill is rounded in the maker’s favour (3.3, rule 2)', () => {
  it('F-219-ladder-rounding: an order costs at least the exact chord price, and under two micro-units more; a sale pays at most it', () => {
    fc.assert(
      fc.property(ladderArb, movesArb(), ({ ladder }, moves) => {
        for (const step of play(ladder, moves)) {
          const [from, to] = [chord(ladder, step.before.state.d), chord(ladder, step.after.state.d)];
          const den = from.d * to.d;
          const pairs = (m: Model) => (m.qYes < m.qNo ? m.qYes : m.qNo);
          // The exact cost of the order, as a fraction of `den`: the change in cash for the position, and in pairs.
          const exact = (pairs(step.after) - pairs(step.before)) * den + to.n * from.d - from.n * to.d;
          expect(step.cost * den).toBeGreaterThanOrEqual(exact);
          expect(step.cost * den).toBeLessThan(exact + 2n * den);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-rounding: the cash held is at least the exact chord at the position, whatever the path', () => {
    fc.assert(
      fc.property(ladderArb, movesArb(), ({ ladder }, moves) => {
        const steps = play(ladder, moves);
        steps.forEach((step, i) => {
          const at = step.after.state;
          const exact = chord(ladder, at.d);
          expect(at.cash * exact.d).toBeGreaterThanOrEqual(exact.n);
          // Each order adds under two micro-units of rounding to the maker's side, no more.
          expect(at.cash * exact.d).toBeLessThan(exact.n + BigInt(2 * (i + 1)) * exact.d);
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-rounding: splitting an order never costs less, and costs at most three micro-units more', () => {
    fc.assert(
      fc.property(
        ladderArb,
        movesArb(8),
        fc.constantFrom(0, 1),
        fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ ladder }, moves, index, action, at, cut) => {
          const steps = play(ladder, moves);
          const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
          const n = sizeOf(ladder, state, { index, action, at, mode: 'any' });
          if (n < 2n) return;
          const sign = action === 'buy' ? 1n : -1n;
          const first = 1n + BigInt(Math.floor(cut * Number(n - 2n)));
          const whole = quote(ladder, state, index, sign * n);
          const a = quote(ladder, state, index, sign * first);
          const b = quote(ladder, a.state, index, sign * (n - first));
          expect(b.state.d).toBe(whole.state.d);
          expect(a.costMicro + b.costMicro).toBeGreaterThanOrEqual(whole.costMicro);
          expect(a.costMicro + b.costMicro).toBeLessThanOrEqual(whole.costMicro + 3n);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-rounding: a round trip never profits, by the sale or by the pair, and costs the same either way', () => {
    fc.assert(
      fc.property(
        ladderArb,
        movesArb(8),
        fc.constantFrom(0, 1),
        fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ ladder }, moves, index, action, at) => {
          const steps = play(ladder, moves);
          const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
          const n = sizeOf(ladder, state, { index, action, at, mode: 'any' });
          if (n === 0n) return;
          const trip = roundTripCost(ladder, state, index, action === 'buy' ? n : -n);
          // Two partial ends at most, each rounded against the trader by under a micro-unit.
          expect(trip).toBeGreaterThanOrEqual(0n);
          expect(trip).toBeLessThanOrEqual(2n);
          if (action === 'buy') {
            // Buying the other outcome and redeeming the pair is the same fill as selling (6.2 (b), (c)).
            expect(pairRoundTripCost(ladder, state, index, n)).toBe(trip);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-rounding: a round trip of whole rungs costs nothing; undoing a whole sequence in reverse leaves the maker at least even', () => {
    fc.assert(
      fc.property(ladderArb, movesArb(), ({ ladder }, moves) => {
        const steps = play(ladder, moves);
        let state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
        let paid = steps.reduce((s, step) => s + step.cost, 0n);
        for (const step of [...steps].reverse()) {
          const q = quote(ladder, state, step.index, -step.shares);
          paid += q.costMicro;
          state = q.state;
        }
        expect(state.d).toBe(0n);
        // Every order and its undo are a round trip, and each of those is at least even for the maker.
        expect(paid).toBeGreaterThanOrEqual(0n);
        expect(state.cash).toBeGreaterThanOrEqual(0n);
        expect(paid).toBe(state.cash);
      }),
      { numRuns: NUM_RUNS },
    );
    const ladder = ladderForCollateral(100_000_000n);
    const rungs = ladder.up[0].size + ladder.up[1].size + ladder.up[2].size;
    expect(roundTripCost(ladder, OPENING, 0, rungs)).toBe(0n);
    expect(roundTripCost(ladder, OPENING, 1, rungs)).toBe(0n);
  });

  it('F-219-ladder-rounding: a YES order at a position costs what a NO order costs at the mirror position (the sides are mirror images)', () => {
    fc.assert(
      fc.property(ladderArb, movesArb(8), fc.double({ min: 0, max: 1, noNaN: true }), ({ ladder }, moves, at) => {
        const steps = play(ladder, moves);
        const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
        const mirror: LadderState = { d: -state.d, cash: state.cash };
        for (const action of ['buy', 'sell'] as const) {
          const n = sizeOf(ladder, state, { index: 0, action, at, mode: 'any' });
          if (n === 0n) continue;
          const shares = action === 'buy' ? n : -n;
          const a = quote(ladder, state, 0, shares);
          const b = quote(ladder, mirror, 1, shares);
          expect(b.costMicro).toBe(a.costMicro);
          expect(b.state.d).toBe(-a.state.d);
          expect(b.state.cash).toBe(a.state.cash);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-rounding: an order past the last rung, or in no outcome, is refused', () => {
    const ladder = ladderForCollateral(100_000_000n);
    const { up, down } = reach(ladder);
    expect(() => quote(ladder, OPENING, 0, up + 1n)).toThrow(RangeError);
    expect(() => quote(ladder, OPENING, 1, down + 1n)).toThrow(RangeError);
    expect(() => quote(ladder, OPENING, 0, -(down + 1n))).toThrow(RangeError);
    expect(() => quote(ladder, OPENING, 2, 1n)).toThrow(RangeError);
    expect(quote(ladder, OPENING, 0, up).state.d).toBe(up);
    expect(quote(ladder, OPENING, 0, 0n)).toEqual({ costMicro: 0n, state: OPENING });
    expect(capacity(ladder, OPENING, 0, 'buy')).toBe(up);
    expect(capacity(ladder, OPENING, 0, 'sell')).toBe(down);
    expect(capacity(ladder, OPENING, 1, 'buy')).toBe(down);
    expect(capacity(ladder, OPENING, 1, 'sell')).toBe(up);
    expect(capacity(ladder, quote(ladder, OPENING, 0, up).state, 0, 'buy')).toBe(0n);
  });
});

describe('F-219-ladder-literal: what is not true of the wording in #219 (3.3)', () => {
  it('F-219-ladder-literal: in the rung 50–51%, the first 90% pays more than the curve and the last 10% less, and the rung’s total is the chord', () => {
    const ladder = ladderForCollateral(100_000_000n);
    const rung = ladder.up[0];
    // 5.7715 shares for 2.9146, at a price of 50.5% (3.3).
    expect(Number(rung.size) / 1e6).toBeCloseTo(5.7715, 3);
    expect(Number(rung.cost) / 1e6).toBeCloseTo(2.9146, 3);
    expect(rungPrice(rung)).toBeCloseTo(0.505, 3);

    const firstShares = (rung.size * 9n) / 10n;
    const first = quote(ladder, OPENING, 0, firstShares);
    const curveFirst = costToTrade([0, 0], 0, Number(firstShares), ladder.b);
    expect(Number(first.costMicro) / 1e6).toBeCloseTo(2.6232, 3);
    expect(curveFirst / 1e6).toBeCloseTo(2.6206, 3);
    expect(Number(first.costMicro)).toBeGreaterThan(curveFirst + 2_000);

    const lastShares = rung.size - firstShares;
    const last = quote(ladder, first.state, 0, lastShares);
    const curveLast = costToTrade([Number(firstShares), 0], 0, Number(lastShares), ladder.b);
    expect(Number(last.costMicro) / 1e6).toBeCloseTo(0.2915, 3);
    expect(curveLast / 1e6).toBeCloseTo(0.2941, 3);
    // The second buyer pays less than the curve would charge, so "the buyer pays the rung's average, never less than the
    // curve" is true only from the rung's lower boundary; the first buyer pays for the second.
    expect(Number(last.costMicro)).toBeLessThan(curveLast - 2_000);

    // The maker's total is the chord: the rung's cost, plus at most the rounding of two partial pieces.
    expect(first.costMicro + last.costMicro).toBeGreaterThanOrEqual(rung.cost);
    expect(first.costMicro + last.costMicro).toBeLessThanOrEqual(rung.cost + 1n);
    expect(last.state.cash).toBe(first.costMicro + last.costMicro);
    expect(last.state.d).toBe(rung.size);
  });
});

describe('F-219-ladder-reserve: the worst case the ladder can still lose (3.4)', () => {
  it('F-219-ladder-reserve: from the opening state it is b·ln(2·top), the asks of one side and not both (98.55 for K = 100)', () => {
    const ladder = ladderForCollateral(100_000_000n);
    const reserve = reserveMicro(ladder, OPENING);
    expect(Number(reserve) / 1e6).toBeCloseTo(98.55, 1);
    const [aboveSide, belowSide] = [reach(ladder).up - sumCost(ladder.up), reach(ladder).down - sumCost(ladder.down)];
    expect(reserve).toBe(aboveSide);
    expect(Math.abs(Number(reserve) - Number(askReserveMicro(ladder.b, 0.5, 0.99)))).toBeLessThanOrEqual(2);
    expect(reserve).toBeLessThan(maxLossMicro(ladder.b));
    // Asks above and bids below cannot both lose: one reserve for both sides, not their sum (3.4).
    expect(belowSide).toBe(aboveSide);
    expect(reserve).toBeLessThan(aboveSide + belowSide);
  });

  it('F-219-ladder-reserve: the asks from a price up to 99% add up to b·ln(0.99/p): 30.74 from 80%, 13.75 from 90%, 5.95 from 95%', () => {
    const ladder = ladderForCollateral(100_000_000n);
    for (const [p, expected] of [
      [0.5, 98.55],
      [0.8, 30.74],
      [0.9, 13.75],
      [0.95, 5.95],
    ] as const) {
      const j = Math.round((p - 0.5) / 0.01);
      const state = quote(ladder, OPENING, 0, sum(ladder.up.slice(0, j))).state;
      const remaining = reserveMicro(ladder, state) - lossMicro(state);
      expect(Number(remaining) / 1e6).toBeCloseTo(expected, 1);
      expect(Math.abs(Number(remaining) - Number(askReserveMicro(ladder.b, 0.5 + j * 0.01, 0.99)))).toBeLessThanOrEqual(
        3,
      );
      // The loss it already carries is b·ln(2p) (3.4).
      expect(Math.abs(Number(lossMicro(state)) - ladder.b * Math.log(2 * (0.5 + j * 0.01)))).toBeLessThanOrEqual(2);
    }
  });

  it('F-219-ladder-reserve: the reserve is the brute-force worst case over every position the ladder can reach, from every state', () => {
    fc.assert(
      fc.property(tinyLadderArb, movesArb(8), fc.double({ min: 0, max: 1, noNaN: true }), (ladder, moves, at) => {
        expect(reserveMicro(ladder, OPENING)).toBe(reserveBruteForce(ladder, OPENING));
        const steps = play(ladder, moves);
        for (const step of steps) {
          expect(reserveMicro(ladder, step.after.state)).toBe(reserveBruteForce(ladder, step.after.state));
        }
        // Also for a ladder with an unfilled rung withdrawn: the rungs left are the ladder.
        const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
        const candidates = unfilled(ladder, state);
        const [side, index] = candidates[Math.min(candidates.length - 1, Math.floor(at * candidates.length))];
        const without = withdrawRung(ladder, state, side, index);
        expect(reserveMicro(without, state)).toBe(reserveBruteForce(without, state));
      }),
      { numRuns: 25 },
    );
  });

  it('F-219-ladder-reserve: it covers every loss that follows, never grows as orders are filled, and never exceeds b·ln 2', () => {
    fc.assert(
      fc.property(ladderArb, movesArb(), ({ ladder }, moves) => {
        const bound = maxLossMicro(ladder.b);
        let previous = reserveMicro(ladder, OPENING);
        const first = previous;
        expect(first).toBeLessThanOrEqual(bound);
        for (const step of play(ladder, moves)) {
          const reserve = reserveMicro(ladder, step.after.state);
          expect(lossMicro(step.after.state)).toBeLessThanOrEqual(first);
          expect(reserve).toBeLessThanOrEqual(previous);
          expect(reserve).toBeGreaterThanOrEqual(lossMicro(step.after.state));
          previous = reserve;
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-reserve: an order to the end of the ladder reaches the reserve', () => {
    fc.assert(
      fc.property(ladderArb, movesArb(), ({ ladder }, moves) => {
        const steps = play(ladder, moves);
        const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
        const { up, down } = reach(ladder);
        const toTop = quote(ladder, state, 0, up - state.d).state;
        const toBottom = quote(ladder, state, 0, -down - state.d).state;
        const larger = lossMicro(toTop) > lossMicro(toBottom) ? lossMicro(toTop) : lossMicro(toBottom);
        expect(reserveMicro(ladder, state)).toBe(larger > lossMicro(state) ? larger : lossMicro(state));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('F-219-ladder-withdraw: an unfilled rung can go and the worst case can only fall (3.4)', () => {
  it('F-219-ladder-withdraw: withdrawing an unfilled rung never raises the reserve, and lowers it by at most the rung’s s·(1 − a)', () => {
    fc.assert(
      fc.property(ladderArb, movesArb(), fc.double({ min: 0, max: 1, noNaN: true }), ({ ladder }, moves, at) => {
        const steps = play(ladder, moves);
        const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
        const candidates = unfilled(ladder, state);
        const [side, index] = candidates[Math.min(candidates.length - 1, Math.floor(at * candidates.length))];
        const rung = (side === 'up' ? ladder.up : ladder.down)[index];
        const without = withdrawRung(ladder, state, side, index);
        const [before, after] = [reserveMicro(ladder, state), reserveMicro(without, state)];
        expect(after).toBeLessThanOrEqual(before);
        expect(before - after).toBeLessThanOrEqual(rung.size - rung.cost);
        // The position and the cash are untouched, and the reach shrinks by the rung.
        const { up, down } = reach(ladder);
        const now = reach(without);
        expect(side === 'up' ? up - now.up : down - now.down).toBe(rung.size);
        expect(side === 'up' ? down - now.down : up - now.up).toBe(0n);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-withdraw: after withdrawing, the new reserve covers every loss that follows, and a rung that has been filled stays', () => {
    fc.assert(
      fc.property(
        ladderArb,
        movesArb(10),
        movesArb(10),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ ladder }, before, after, at) => {
          const steps = play(ladder, before);
          const last = steps.length > 0 ? steps[steps.length - 1].after : START;
          const candidates = unfilled(ladder, last.state);
          const [side, index] = candidates[Math.min(candidates.length - 1, Math.floor(at * candidates.length))];
          const without = withdrawRung(ladder, last.state, side, index);
          const reserve = reserveMicro(without, last.state);
          expect(reserve).toBeLessThanOrEqual(maxLossMicro(ladder.b));
          for (const step of play(without, after, last)) {
            expect(lossMicro(step.after.state)).toBeLessThanOrEqual(reserve);
          }
          // Filled rungs are not withdrawable, on either side.
          for (const filledSide of ['up', 'down'] as const) {
            (filledSide === 'up' ? ladder.up : ladder.down).forEach((_, i) => {
              if (filledOf(ladder, last.state, filledSide, i) > 0n) {
                expect(() => withdrawRung(ladder, last.state, filledSide, i)).toThrow(RangeError);
              }
            });
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-ladder-withdraw: from the opening state the outermost ask goes first and the reserve falls by its s·(1 − a)', () => {
    const ladder = ladderForCollateral(100_000_000n);
    const last = ladder.up.length - 1;
    const rung = ladder.up[last];
    const [before, after] = [
      reserveMicro(ladder, OPENING),
      reserveMicro(withdrawRung(ladder, OPENING, 'up', last), OPENING),
    ];
    // The top and the bottom reach the same loss, so removing one end moves the reserve only once the other is removed too.
    expect(after).toBe(before);
    const both = withdrawRung(withdrawRung(ladder, OPENING, 'up', last), OPENING, 'down', last);
    expect(before - reserveMicro(both, OPENING)).toBe(rung.size - rung.cost);
    expect(() => withdrawRung(ladder, OPENING, 'up', 99)).toThrow(RangeError);
    expect(() => withdrawRung(ladder, quote(ladder, OPENING, 0, 1n).state, 'up', 0)).toThrow(RangeError);
    expect(() => withdrawRung(ladder, quote(ladder, OPENING, 0, 1n).state, 'down', 0)).not.toThrow();
  });
});

describe('F-219-ladder-prices: what a taker meets at a position', () => {
  it('F-219-ladder-prices: the ask and bid are the rungs on either side of the position; none at the ends', () => {
    const ladder = ladderForCollateral(100_000_000n);
    const { up, down } = reach(ladder);
    const open = yesPrices(ladder, 0n);
    expect(open.ask).toBeCloseTo(rungPrice(ladder.up[0]), 12);
    expect(open.bid).toBeCloseTo(1 - rungPrice(ladder.down[0]), 12);
    expect((open.ask as number) + (open.bid as number)).toBeCloseTo(1, 12);
    // Inside a rung, bid and ask are the rung's price.
    const inside = yesPrices(ladder, 1n);
    expect(inside.ask).toBe(inside.bid);
    expect(yesPrices(ladder, up).ask).toBeNull();
    expect(yesPrices(ladder, up).bid).toBeCloseTo(rungPrice(ladder.up[ladder.up.length - 1]), 12);
    expect(yesPrices(ladder, -down).bid).toBeNull();
    expect(yesPrices(ladder, -down).ask).toBeCloseTo(1 - rungPrice(ladder.down[ladder.down.length - 1]), 12);
    // Below the opening price the YES price of a rung is one minus its NO price: it rises toward the opening price.
    expect(yesPrices(ladder, -down).ask as number).toBeLessThan(0.02);
  });

  it('F-219-ladder-prices: prices never fall as the position rises, and the ask is never below the bid', () => {
    fc.assert(
      fc.property(ladderArb, ({ ladder }) => {
        let last = 0;
        for (const knot of knotPositions(ladder)) {
          const { ask, bid } = yesPrices(ladder, knot);
          if (bid !== null) {
            expect(bid).toBeGreaterThanOrEqual(last);
            last = bid;
          }
          if (ask !== null) {
            expect(ask).toBeGreaterThanOrEqual(last);
            last = ask;
          }
          if (ask !== null && bid !== null) expect(ask).toBeGreaterThanOrEqual(bid);
        }
      }),
      { numRuns: 40 },
    );
  });
});

describe('F-219-ladder-imports: a maker’s maths belongs to the maker', () => {
  it('F-219-ladder-imports: the module imports only lib/money, not the LMSR (tests/unit/maker-imports.test.ts lists who may)', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'lib', 'ladder.ts'), 'utf8');
    const specifiers = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(specifiers).toEqual(['@/lib/money']);
  });
});
