import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { cost, costToTrade } from '@/lib/lmsr';
import { costToMicro } from '@/lib/money';
import {
  BOOK_DEFAULTS,
  OPENING,
  askReserveMicro,
  bForCollateral,
  buildBook,
  capacity,
  filledOf,
  boundaryPositions,
  bookForCollateral,
  lossMicro,
  maxLossMicro,
  orderRoom,
  pairRoundTripCost,
  quote,
  reach,
  reserveBruteForce,
  reserveMicro,
  roundTripCost,
  levelPrice,
  withdrawLevel,
  yesPrices,
  type Book,
  type BookOptions,
  type BookState,
  type Level,
  type Side,
} from '@/lib/book';

/**
 * Issue #219, step 5 of `specs/market-maker.md` (section 9): the book as a pure module, and the bridge from the LMSR
 * as a property test. The lemma of section 3 says a book of levels priced from the curve has the LMSR's cash at every
 * level boundary, at least it in between, so a loss of at most `b·ln 2`. Here that is checked in integers, on random
 * books and random sequences of orders, against `lib/lmsr.ts` (which the module itself does not import) and against an
 * exact rational model of the chord written in this file.
 *
 * What the tests hold the module to, besides the lemma: every fill is rounded in the maker's favour (an order costs at
 * least, and pays at most, the exact chord price), so a round trip never profits; the reserve is the brute-force
 * worst case and covers every future loss; withdrawing an unfilled level never raises it.
 */

const NUM_RUNS = 150;

const abs = (x: bigint): bigint => (x < 0n ? -x : x);
const smaller = (x: bigint, y: bigint): bigint => (x < y ? x : y);

/** The spec's book: 1% steps to 99% (98 levels), the one its numbers (3.4, 10.2) are written for. */
const SPEC: BookOptions = { step: 0.01, top: 0.99 };

/** The step and cut of a book: the spec's and the platform's (0.1%, `BOOK_DEFAULTS`); the others vary the number and size of the levels. */
const optionSets: BookOptions[] = [
  SPEC,
  { step: 0.001, top: 0.99 },
  { step: 0.02, top: 0.98 },
  { step: 0.05, top: 0.95 },
  { step: 0.1, top: 0.9 },
  { step: 0.005, top: 0.99 },
];

/** A market of 1 to 1,000 units of collateral (`b = K / ln 2`), with one of the option sets. */
const bookArb = fc
  .record({ collateral: fc.bigInt({ min: 1_000_000n, max: 1_000_000_000n }), options: fc.constantFrom(...optionSets) })
  .map(({ collateral, options }) => ({ book: bookForCollateral(collateral, options), options }));

/** A tiny market (`b` of a few hundred micro-units), small enough to walk every micro-share of its reach. */
const tinyBookArb = fc
  .record({
    b: fc.integer({ min: 60, max: 400 }),
    options: fc.constantFrom<BookOptions>({ step: 0.1, top: 0.9 }, { step: 0.05, top: 0.95 }, { step: 0.05, top: 0.9 }),
  })
  .map(({ b, options }) => buildBook(b, options));

interface Move {
  index: number;
  action: 'buy' | 'sell';
  at: number;
  mode: 'any' | 'boundary' | 'small' | 'level';
}

const movesArb = (max = 25) =>
  fc.array(
    fc.record({
      index: fc.constantFrom(0, 1),
      action: fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
      at: fc.double({ min: 0, max: 1, noNaN: true }),
      mode: fc.constantFrom<Move['mode']>('any', 'any', 'boundary', 'small', 'level'),
    }),
    { minLength: 1, maxLength: max },
  );

const boundaryMovesArb = fc.array(
  fc.record({
    index: fc.constantFrom(0, 1),
    action: fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
    at: fc.double({ min: 0, max: 1, noNaN: true }),
    mode: fc.constant<Move['mode']>('boundary'),
  }),
  { minLength: 1, maxLength: 30 },
);

/** The number of shares a move trades from this state: 0 when there is no room for it. */
function sizeOf(book: Book, state: BookState, m: Move): bigint {
  const room = capacity(book, state, m.index, m.action);
  if (room === 0n) return 0n;
  const movesUp = (m.index === 0) === (m.action === 'buy');
  if (m.mode === 'boundary') {
    // Exactly to a level boundary: whole levels only.
    const ends = boundaryPositions(book).filter((k) => (movesUp ? k > state.d : k < state.d));
    if (ends.length === 0) return 0n;
    return abs(ends[Math.min(ends.length - 1, Math.floor(m.at * ends.length))] - state.d);
  }
  if (m.mode === 'small') return smaller(room, 1n + BigInt(Math.floor(m.at * 40)));
  if (m.mode === 'level') return smaller(room, 1n + BigInt(Math.floor(m.at * Number(book.up[0].size))));
  return 1n + BigInt(Math.floor(m.at * Number(room - 1n)));
}

/** What the engine would hold after a sequence of orders: the shares of each outcome, and the maker's total cash. */
interface Model {
  state: BookState;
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

function play(book: Book, moves: Move[], from: Model = START): Step[] {
  const steps: Step[] = [];
  let model = from;
  for (const m of moves) {
    const n = sizeOf(book, model.state, m);
    if (n === 0n) continue;
    const shares = m.action === 'buy' ? n : -n;
    const q = quote(book, model.state, m.index, shares);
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

/**
 * The exact cash for the position `d` with pairs set aside: the chord through the level boundaries, as a fraction.
 * Written afresh here, by position, not by piece.
 */
function chord(book: Book, d: bigint): Frac {
  const levels = d >= 0n ? book.up : book.down;
  const offset = abs(d);
  let sum = 0n;
  let start = 0n;
  for (const level of levels) {
    if (offset >= start + level.size) {
      sum += level.cost;
      start += level.size;
    } else {
      return { n: sum * level.size + level.cost * (offset - start), d: level.size };
    }
  }
  return { n: sum, d: 1n };
}

/** The LMSR's real cash for the position `d`, pairs set aside: `F(|d|) − F(0)`, in floats. */
const lmsrCash = (b: number, d: bigint): number => cost([Number(abs(d)), 0], b) - cost([0, 0], b);

/** What `costToMicro(costToTrade(...))` charges for one order from the opening state that ends at the position `d`. */
const lmsrFromOpening = (b: number, d: bigint): bigint =>
  costToMicro(costToTrade([0, 0], d >= 0n ? 0 : 1, Number(abs(d)), b));

const sum = (levels: readonly Level[]): bigint => levels.reduce((s, r) => s + r.size, 0n);
const sumCost = (levels: readonly Level[]): bigint => levels.reduce((s, r) => s + r.cost, 0n);

/** Every level of both sides that holds no shares in this state, as [side, index]. */
function unfilled(book: Book, state: BookState): [Side, number][] {
  const out: [Side, number][] = [];
  for (const side of ['up', 'down'] as const) {
    (side === 'up' ? book.up : book.down).forEach((_, i) => {
      if (filledOf(book, state, side, i) === 0n) out.push([side, i]);
    });
  }
  return out;
}

describe('F-219-book: a book that reproduces the LMSR at its level boundaries (specs/market-maker.md 3, 9 step 5)', () => {
  it('F-219-book-build: 1% levels for K = 100 are the spec’s (98 levels, the middle one 5.77 shares for 2.91), priced between their level boundaries', () => {
    const book = bookForCollateral(100_000_000n, SPEC);
    expect(book.up).toHaveLength(49);
    expect(book.down).toHaveLength(49);
    expect(book.b / 1e6).toBeCloseTo(144.2695, 3);
    expect(Number(book.up[0].size) / 1e6).toBeCloseTo(5.7715, 3);
    expect(Number(book.up[0].cost) / 1e6).toBeCloseTo(2.9146, 3);
    // The cash at the last level boundary is the LMSR's, b·ln((1−0.5)/(1−0.99)) (3.1, 10.2).
    const topCost = book.up.reduce((s, r) => s + r.cost, 0n);
    expect(Math.abs(Number(topCost) - book.b * Math.log(50))).toBeLessThanOrEqual(1);
    // 98 levels, 49 each side; the reach is b·logit(0.99).
    expect(Number(reach(book).up) / 1e6).toBeCloseTo(144.2695 * Math.log(99), 2);
  });

  it('F-219-book-build: every level is priced strictly between the two prices it spans, the sides are mirrors, and the cash at each level boundary follows 10.2', () => {
    fc.assert(
      fc.property(bookArb, ({ book, options }) => {
        const step = options.step as number;
        expect(book.down).toEqual(book.up);
        let boundary = 0n;
        let cash = 0n;
        book.up.forEach((level, i) => {
          expect(level.size).toBeGreaterThan(0n);
          expect(level.cost).toBeGreaterThanOrEqual(0n);
          expect(level.cost).toBeLessThanOrEqual(level.size);
          const lower = 0.5 + i * step;
          const upper = 0.5 + (i + 1) * step;
          const price = levelPrice(level);
          expect(price).toBeGreaterThan(lower);
          expect(price).toBeLessThan(upper);
          boundary += level.size;
          cash += level.cost;
          // b·ln((1 − p1)/(1 − p2)) from the opening price (10.2): the integer cash is within a micro-unit or two.
          expect(Math.abs(Number(cash) - book.b * Math.log(0.5 / (1 - upper)))).toBeLessThan(2.5);
          // The level boundary is b·logit p, rounded to a micro-share.
          expect(Math.abs(Number(boundary) - book.b * Math.log(upper / (1 - upper)))).toBeLessThanOrEqual(0.5 + 1e-3);
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-default: the platform’s book has levels of 0.1% (490 on each side) and a cap of 250 levels for one order, as the simulation (#219) found', () => {
    expect(BOOK_DEFAULTS).toEqual({ step: 0.001, top: 0.99, maxLevels: 250 });
    const book = bookForCollateral(100_000_000n);
    expect(book.up).toHaveLength(490);
    expect(book.down).toHaveLength(490);
    expect(book.maxLevels).toBe(250);
    // The first level is the 50–50.1% one: 0.577 shares for 0.289, and the cash at 99% is the LMSR's, as at any spacing.
    expect(Number(book.up[0].size) / 1e6).toBeCloseTo(0.5771, 3);
    expect(Number(book.up[0].cost) / 1e6).toBeCloseTo(0.2888, 3);
    const topCost = book.up.reduce((s, r) => s + r.cost, 0n);
    expect(Math.abs(Number(topCost) - book.b * Math.log(50))).toBeLessThanOrEqual(1);
    expect(Number(reach(book).up) / 1e6).toBeCloseTo(144.2695 * Math.log(99), 2);
    // The same book as the spec's 1% one at every 10th level boundary: the cash at the level boundaries is the LMSR's.
    const spec = bookForCollateral(100_000_000n, SPEC);
    const fine = boundaryPositions(book);
    const coarse = boundaryPositions(spec);
    for (let i = 0; i < coarse.length; i += 1)
      expect(Math.abs(Number(fine[i * 10] - coarse[i]))).toBeLessThanOrEqual(1);
    expect(buildBook(book.b).up).toEqual(book.up);
  });

  it('F-219-book-room: one order takes a piece of at most maxLevels levels, counted from the position, and the room is the edge', () => {
    // The number of levels a move from `from` to `to` takes a piece of, counted from the level boundaries alone: the
    // boundaries strictly inside the move, and one more.
    const touched = (book: Book, from: bigint, to: bigint): number => {
      const [low, high] = from < to ? [from, to] : [to, from];
      return boundaryPositions(book).filter((x) => x > low && x < high).length + 1;
    };
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1_000_000n, max: 20_000_000n }),
        fc.constantFrom<BookOptions>({ step: 0.05, top: 0.95 }, { step: 0.02, top: 0.98 }, { step: 0.1, top: 0.9 }),
        fc.integer({ min: 1, max: 12 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.constantFrom(0, 1),
        fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
        fc.boolean(),
        (collateral, options, cap, where, index, action, onBoundary) => {
          const book = bookForCollateral(collateral, { ...options, maxLevels: cap });
          const { up, down } = reach(book);
          const at = boundaryPositions(book);
          // A position anywhere in the book, or exactly at a level boundary.
          const d = onBoundary
            ? at[Math.floor(where * (at.length - 1))]
            : -down + BigInt(Math.floor(where * Number(up + down)));
          const { room, by } = orderRoom(book, d, index, action);
          const end = capacity(book, { d, cash: 0n }, index, action);
          const movesUp = (index === 0) === (action === 'buy');
          const to = (shares: bigint): bigint => (movesUp ? d + shares : d - shares);
          expect(room).toBeLessThanOrEqual(end);
          expect(by).toBe(room < end ? 'cap' : 'end');
          if (room > 0n) expect(touched(book, d, to(room))).toBeLessThanOrEqual(cap);
          // One micro-share more would take a piece of one level more than the cap (when the end is not the limit).
          if (by === 'cap') expect(touched(book, d, to(room + 1n))).toBe(cap + 1);
          // And without a cap the room is the end of the book.
          const open: Book = { b: book.b, up: book.up, down: book.down };
          expect(orderRoom(open, d, index, action)).toEqual({ room: end, by: 'end' });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-build: refuses a b so small that a level would hold no share, and bad options', () => {
    expect(() => buildBook(1, { step: 0.01 })).toThrow(RangeError);
    expect(() => buildBook(1e6, { maxLevels: 0 })).toThrow(RangeError);
    expect(() => buildBook(1e6, { maxLevels: 2.5 })).toThrow(RangeError);
    expect(() => buildBook(0)).toThrow(RangeError);
    expect(() => buildBook(Number.NaN)).toThrow(RangeError);
    expect(() => buildBook(1e6, { step: 0 })).toThrow(RangeError);
    expect(() => buildBook(1e6, { top: 0.5 })).toThrow(RangeError);
    expect(() => buildBook(1e6, { top: 1 })).toThrow(RangeError);
    expect(() => buildBook(1e6, { step: 0.3, top: 0.7 })).toThrow(RangeError);
  });

  it('F-219-book-build: b follows from the collateral and the creator pays at most it (rule 4, #386)', () => {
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

describe('F-219-book-bridge: the cash is the LMSR’s at every level boundary and at least it between them (3.2)', () => {
  it('F-219-book-bridge: one order from the opening state to a level boundary costs what the LMSR charges, to the micro-unit, for YES and for NO', () => {
    fc.assert(
      fc.property(bookArb, ({ book }) => {
        for (const boundary of boundaryPositions(book)) {
          if (boundary === 0n) continue;
          // A YES buy ends above the opening position, a NO buy below it.
          const index = boundary > 0n ? 0 : 1;
          const q = quote(book, OPENING, index, abs(boundary));
          expect(q.state.d).toBe(boundary);
          expect(q.costMicro).toBe(lmsrFromOpening(book.b, boundary));
          expect(q.state.cash).toBe(q.costMicro);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-bridge: a walk from level boundary to level boundary, either outcome, either way, leaves the cash at the LMSR’s integer cost at each level boundary', () => {
    fc.assert(
      fc.property(bookArb, boundaryMovesArb, ({ book }, moves) => {
        for (const step of play(book, moves)) {
          const at = step.after.state;
          // Whole levels are priced exactly, so the path does not matter: the cash is a function of the position alone.
          expect(at.cash).toBe(lmsrFromOpening(book.b, at.d));
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-bridge: from one level boundary to another the book is within a micro-unit of the LMSR’s real cost', () => {
    fc.assert(
      fc.property(
        bookArb,
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ book }, x, y) => {
          const boundaries = boundaryPositions(book);
          const from = boundaries[Math.floor(x * (boundaries.length - 1))];
          const to = boundaries[Math.floor(y * (boundaries.length - 1))];
          if (from === to) return;
          const start: BookState = quote(book, OPENING, 0, from).state;
          const q = quote(book, start, 0, to - from);
          const exact = costToTrade([Number(from), 0], 0, Number(to - from), book.b);
          expect(Math.abs(Number(q.costMicro) - exact)).toBeLessThan(1 + 1e-3);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-bridge: between level boundaries the cash is at least the LMSR’s, and above it by at most the chord gap and the rounding', () => {
    fc.assert(
      fc.property(bookArb, movesArb(), ({ book }, moves) => {
        // The chord of a convex curve over a level of width s lies above it by at most s²/8 · max F'' ≤ s²/(32 b).
        const widest = book.up.reduce((m, r) => (r.size > m ? r.size : m), 0n);
        const gap = Number(widest) ** 2 / (32 * book.b);
        const steps = play(book, moves);
        steps.forEach((step, i) => {
          const at = step.after.state;
          const real = lmsrCash(book.b, at.d);
          expect(Number(at.cash)).toBeGreaterThanOrEqual(real - 1e-3);
          // One micro-unit for the rounded level boundaries, up to two for each order's partial ends.
          expect(Number(at.cash) - real).toBeLessThanOrEqual(gap + 1 + 2 * (i + 1) + 1e-3);
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-bridge: the loss never exceeds the LMSR’s at the same position, and so never b·ln 2', () => {
    fc.assert(
      fc.property(bookArb, movesArb(), ({ book }, moves) => {
        const bound = maxLossMicro(book.b);
        for (const step of play(book, moves)) {
          const at = step.after.state;
          // The LMSR's loss at this position is b·ln(2·price of the winner) = |d| − (F(|d|) − F(0)).
          const lmsrLoss = Number(abs(at.d)) - lmsrCash(book.b, at.d);
          expect(Number(lossMicro(at))).toBeLessThanOrEqual(lmsrLoss + 1e-3);
          expect(lossMicro(at)).toBeLessThanOrEqual(bound);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-bridge: the cash for a position is the cash of its shares with pairs set aside, so a pair redeems at exactly 1', () => {
    fc.assert(
      fc.property(bookArb, movesArb(), ({ book }, moves) => {
        for (const step of play(book, moves)) {
          const { state, qYes, qNo, cash } = step.after;
          expect(state.d).toBe(qYes - qNo);
          // The maker's cash is the book's cash plus one unit for each pair that is out (6.2 (a)): redeeming a pair
          // takes 1 from the cash and 1 from each share count and moves neither `d` nor the book's cash.
          expect(cash - (qYes < qNo ? qYes : qNo)).toBe(state.cash);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('F-219-book-rounding: every fill is rounded in the maker’s favour (3.3, rule 2)', () => {
  it('F-219-book-rounding: an order costs at least the exact chord price, and under two micro-units more; a sale pays at most it', () => {
    fc.assert(
      fc.property(bookArb, movesArb(), ({ book }, moves) => {
        for (const step of play(book, moves)) {
          const [from, to] = [chord(book, step.before.state.d), chord(book, step.after.state.d)];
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

  it('F-219-book-rounding: the cash held is at least the exact chord at the position, whatever the path', () => {
    fc.assert(
      fc.property(bookArb, movesArb(), ({ book }, moves) => {
        const steps = play(book, moves);
        steps.forEach((step, i) => {
          const at = step.after.state;
          const exact = chord(book, at.d);
          expect(at.cash * exact.d).toBeGreaterThanOrEqual(exact.n);
          // Each order adds under two micro-units of rounding to the maker's side, no more.
          expect(at.cash * exact.d).toBeLessThan(exact.n + BigInt(2 * (i + 1)) * exact.d);
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-rounding: splitting an order never costs less, and costs at most three micro-units more', () => {
    fc.assert(
      fc.property(
        bookArb,
        movesArb(8),
        fc.constantFrom(0, 1),
        fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ book }, moves, index, action, at, cut) => {
          const steps = play(book, moves);
          const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
          const n = sizeOf(book, state, { index, action, at, mode: 'any' });
          if (n < 2n) return;
          const sign = action === 'buy' ? 1n : -1n;
          const first = 1n + BigInt(Math.floor(cut * Number(n - 2n)));
          const whole = quote(book, state, index, sign * n);
          const a = quote(book, state, index, sign * first);
          const b = quote(book, a.state, index, sign * (n - first));
          expect(b.state.d).toBe(whole.state.d);
          expect(a.costMicro + b.costMicro).toBeGreaterThanOrEqual(whole.costMicro);
          expect(a.costMicro + b.costMicro).toBeLessThanOrEqual(whole.costMicro + 3n);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-rounding: a round trip never profits, by the sale or by the pair, and costs the same either way', () => {
    fc.assert(
      fc.property(
        bookArb,
        movesArb(8),
        fc.constantFrom(0, 1),
        fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ book }, moves, index, action, at) => {
          const steps = play(book, moves);
          const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
          const n = sizeOf(book, state, { index, action, at, mode: 'any' });
          if (n === 0n) return;
          const trip = roundTripCost(book, state, index, action === 'buy' ? n : -n);
          // Two partial ends at most, each rounded against the trader by under a micro-unit.
          expect(trip).toBeGreaterThanOrEqual(0n);
          expect(trip).toBeLessThanOrEqual(2n);
          if (action === 'buy') {
            // Buying the other outcome and redeeming the pair is the same fill as selling (6.2 (b), (c)).
            expect(pairRoundTripCost(book, state, index, n)).toBe(trip);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-rounding: a round trip of whole levels costs nothing; undoing a whole sequence in reverse leaves the maker at least even', () => {
    fc.assert(
      fc.property(bookArb, movesArb(), ({ book }, moves) => {
        const steps = play(book, moves);
        let state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
        let paid = steps.reduce((s, step) => s + step.cost, 0n);
        for (const step of [...steps].reverse()) {
          const q = quote(book, state, step.index, -step.shares);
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
    const book = bookForCollateral(100_000_000n, SPEC);
    const levels = book.up[0].size + book.up[1].size + book.up[2].size;
    expect(roundTripCost(book, OPENING, 0, levels)).toBe(0n);
    expect(roundTripCost(book, OPENING, 1, levels)).toBe(0n);
  });

  it('F-219-book-rounding: a YES order at a position costs what a NO order costs at the mirror position (the sides are mirror images)', () => {
    fc.assert(
      fc.property(bookArb, movesArb(8), fc.double({ min: 0, max: 1, noNaN: true }), ({ book }, moves, at) => {
        const steps = play(book, moves);
        const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
        const mirror: BookState = { d: -state.d, cash: state.cash };
        for (const action of ['buy', 'sell'] as const) {
          const n = sizeOf(book, state, { index: 0, action, at, mode: 'any' });
          if (n === 0n) continue;
          const shares = action === 'buy' ? n : -n;
          const a = quote(book, state, 0, shares);
          const b = quote(book, mirror, 1, shares);
          expect(b.costMicro).toBe(a.costMicro);
          expect(b.state.d).toBe(-a.state.d);
          expect(b.state.cash).toBe(a.state.cash);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-rounding: an order past the last level, or in no outcome, is refused', () => {
    const book = bookForCollateral(100_000_000n, SPEC);
    const { up, down } = reach(book);
    expect(() => quote(book, OPENING, 0, up + 1n)).toThrow(RangeError);
    expect(() => quote(book, OPENING, 1, down + 1n)).toThrow(RangeError);
    expect(() => quote(book, OPENING, 0, -(down + 1n))).toThrow(RangeError);
    expect(() => quote(book, OPENING, 2, 1n)).toThrow(RangeError);
    expect(quote(book, OPENING, 0, up).state.d).toBe(up);
    expect(quote(book, OPENING, 0, 0n)).toEqual({ costMicro: 0n, state: OPENING });
    expect(capacity(book, OPENING, 0, 'buy')).toBe(up);
    expect(capacity(book, OPENING, 0, 'sell')).toBe(down);
    expect(capacity(book, OPENING, 1, 'buy')).toBe(down);
    expect(capacity(book, OPENING, 1, 'sell')).toBe(up);
    expect(capacity(book, quote(book, OPENING, 0, up).state, 0, 'buy')).toBe(0n);
  });
});

describe('F-219-book-literal: what is not true of the wording in #219 (3.3)', () => {
  it('F-219-book-literal: in the level 50–51%, the first 90% pays more than the curve and the last 10% less, and the level’s total is the chord', () => {
    const book = bookForCollateral(100_000_000n, SPEC);
    const level = book.up[0];
    // 5.7715 shares for 2.9146, at a price of 50.5% (3.3).
    expect(Number(level.size) / 1e6).toBeCloseTo(5.7715, 3);
    expect(Number(level.cost) / 1e6).toBeCloseTo(2.9146, 3);
    expect(levelPrice(level)).toBeCloseTo(0.505, 3);

    const firstShares = (level.size * 9n) / 10n;
    const first = quote(book, OPENING, 0, firstShares);
    const curveFirst = costToTrade([0, 0], 0, Number(firstShares), book.b);
    expect(Number(first.costMicro) / 1e6).toBeCloseTo(2.6232, 3);
    expect(curveFirst / 1e6).toBeCloseTo(2.6206, 3);
    expect(Number(first.costMicro)).toBeGreaterThan(curveFirst + 2_000);

    const lastShares = level.size - firstShares;
    const last = quote(book, first.state, 0, lastShares);
    const curveLast = costToTrade([Number(firstShares), 0], 0, Number(lastShares), book.b);
    expect(Number(last.costMicro) / 1e6).toBeCloseTo(0.2915, 3);
    expect(curveLast / 1e6).toBeCloseTo(0.2941, 3);
    // The second buyer pays less than the curve would charge, so "the buyer pays the level's average, never less than
    // the curve" is true only from the level's lower boundary; the first buyer pays for the second.
    expect(Number(last.costMicro)).toBeLessThan(curveLast - 2_000);

    // The maker's total is the chord: the level's cost, plus at most the rounding of two partial pieces.
    expect(first.costMicro + last.costMicro).toBeGreaterThanOrEqual(level.cost);
    expect(first.costMicro + last.costMicro).toBeLessThanOrEqual(level.cost + 1n);
    expect(last.state.cash).toBe(first.costMicro + last.costMicro);
    expect(last.state.d).toBe(level.size);
  });
});

describe('F-219-book-reserve: the worst case the book can still lose (3.4)', () => {
  it('F-219-book-reserve: from the opening state it is b·ln(2·top), the asks of one side and not both (98.55 for K = 100)', () => {
    const book = bookForCollateral(100_000_000n, SPEC);
    const reserve = reserveMicro(book, OPENING);
    expect(Number(reserve) / 1e6).toBeCloseTo(98.55, 1);
    const [aboveSide, belowSide] = [reach(book).up - sumCost(book.up), reach(book).down - sumCost(book.down)];
    expect(reserve).toBe(aboveSide);
    expect(Math.abs(Number(reserve) - Number(askReserveMicro(book.b, 0.5, 0.99)))).toBeLessThanOrEqual(2);
    expect(reserve).toBeLessThan(maxLossMicro(book.b));
    // Asks above and bids below cannot both lose: one reserve for both sides, not their sum (3.4).
    expect(belowSide).toBe(aboveSide);
    expect(reserve).toBeLessThan(aboveSide + belowSide);
  });

  it('F-219-book-reserve: the asks from a price up to 99% add up to b·ln(0.99/p): 30.74 from 80%, 13.75 from 90%, 5.95 from 95%', () => {
    const book = bookForCollateral(100_000_000n, SPEC);
    for (const [p, expected] of [
      [0.5, 98.55],
      [0.8, 30.74],
      [0.9, 13.75],
      [0.95, 5.95],
    ] as const) {
      const j = Math.round((p - 0.5) / 0.01);
      const state = quote(book, OPENING, 0, sum(book.up.slice(0, j))).state;
      const remaining = reserveMicro(book, state) - lossMicro(state);
      expect(Number(remaining) / 1e6).toBeCloseTo(expected, 1);
      expect(Math.abs(Number(remaining) - Number(askReserveMicro(book.b, 0.5 + j * 0.01, 0.99)))).toBeLessThanOrEqual(
        3,
      );
      // The loss it already carries is b·ln(2p) (3.4).
      expect(Math.abs(Number(lossMicro(state)) - book.b * Math.log(2 * (0.5 + j * 0.01)))).toBeLessThanOrEqual(2);
    }
  });

  it('F-219-book-reserve: the reserve is the brute-force worst case over every position the book can reach, from every state', () => {
    fc.assert(
      fc.property(tinyBookArb, movesArb(8), fc.double({ min: 0, max: 1, noNaN: true }), (book, moves, at) => {
        expect(reserveMicro(book, OPENING)).toBe(reserveBruteForce(book, OPENING));
        const steps = play(book, moves);
        for (const step of steps) {
          expect(reserveMicro(book, step.after.state)).toBe(reserveBruteForce(book, step.after.state));
        }
        // Also for a book with an unfilled level withdrawn: the levels left are the book.
        const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
        const candidates = unfilled(book, state);
        const [side, index] = candidates[Math.min(candidates.length - 1, Math.floor(at * candidates.length))];
        const without = withdrawLevel(book, state, side, index);
        expect(reserveMicro(without, state)).toBe(reserveBruteForce(without, state));
      }),
      { numRuns: 25 },
    );
  });

  it('F-219-book-reserve: it covers every loss that follows, never grows as orders are filled, and never exceeds b·ln 2', () => {
    fc.assert(
      fc.property(bookArb, movesArb(), ({ book }, moves) => {
        const bound = maxLossMicro(book.b);
        let previous = reserveMicro(book, OPENING);
        const first = previous;
        expect(first).toBeLessThanOrEqual(bound);
        for (const step of play(book, moves)) {
          const reserve = reserveMicro(book, step.after.state);
          expect(lossMicro(step.after.state)).toBeLessThanOrEqual(first);
          expect(reserve).toBeLessThanOrEqual(previous);
          expect(reserve).toBeGreaterThanOrEqual(lossMicro(step.after.state));
          previous = reserve;
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-reserve: an order to the end of the book reaches the reserve', () => {
    fc.assert(
      fc.property(bookArb, movesArb(), ({ book }, moves) => {
        const steps = play(book, moves);
        const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
        const { up, down } = reach(book);
        const toTop = quote(book, state, 0, up - state.d).state;
        const toBottom = quote(book, state, 0, -down - state.d).state;
        const larger = lossMicro(toTop) > lossMicro(toBottom) ? lossMicro(toTop) : lossMicro(toBottom);
        expect(reserveMicro(book, state)).toBe(larger > lossMicro(state) ? larger : lossMicro(state));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('F-219-book-withdraw: an unfilled level can go and the worst case can only fall (3.4)', () => {
  it('F-219-book-withdraw: withdrawing an unfilled level never raises the reserve, and lowers it by at most the level’s s·(1 − a)', () => {
    fc.assert(
      fc.property(bookArb, movesArb(), fc.double({ min: 0, max: 1, noNaN: true }), ({ book }, moves, at) => {
        const steps = play(book, moves);
        const state = steps.length > 0 ? steps[steps.length - 1].after.state : OPENING;
        const candidates = unfilled(book, state);
        const [side, index] = candidates[Math.min(candidates.length - 1, Math.floor(at * candidates.length))];
        const level = (side === 'up' ? book.up : book.down)[index];
        const without = withdrawLevel(book, state, side, index);
        const [before, after] = [reserveMicro(book, state), reserveMicro(without, state)];
        expect(after).toBeLessThanOrEqual(before);
        expect(before - after).toBeLessThanOrEqual(level.size - level.cost);
        // The position and the cash are untouched, and the reach shrinks by the level.
        const { up, down } = reach(book);
        const now = reach(without);
        expect(side === 'up' ? up - now.up : down - now.down).toBe(level.size);
        expect(side === 'up' ? down - now.down : up - now.up).toBe(0n);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-withdraw: after withdrawing, the new reserve covers every loss that follows, and a level that has been filled stays', () => {
    fc.assert(
      fc.property(
        bookArb,
        movesArb(10),
        movesArb(10),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ book }, before, after, at) => {
          const steps = play(book, before);
          const last = steps.length > 0 ? steps[steps.length - 1].after : START;
          const candidates = unfilled(book, last.state);
          const [side, index] = candidates[Math.min(candidates.length - 1, Math.floor(at * candidates.length))];
          const without = withdrawLevel(book, last.state, side, index);
          const reserve = reserveMicro(without, last.state);
          expect(reserve).toBeLessThanOrEqual(maxLossMicro(book.b));
          for (const step of play(without, after, last)) {
            expect(lossMicro(step.after.state)).toBeLessThanOrEqual(reserve);
          }
          // Filled levels are not withdrawable, on either side.
          for (const filledSide of ['up', 'down'] as const) {
            (filledSide === 'up' ? book.up : book.down).forEach((_, i) => {
              if (filledOf(book, last.state, filledSide, i) > 0n) {
                expect(() => withdrawLevel(book, last.state, filledSide, i)).toThrow(RangeError);
              }
            });
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-book-withdraw: from the opening state the outermost ask goes first and the reserve falls by its s·(1 − a)', () => {
    const book = bookForCollateral(100_000_000n, SPEC);
    const last = book.up.length - 1;
    const level = book.up[last];
    const [before, after] = [
      reserveMicro(book, OPENING),
      reserveMicro(withdrawLevel(book, OPENING, 'up', last), OPENING),
    ];
    // The top and the bottom reach the same loss, so removing one end moves the reserve only once the other is removed
    // too.
    expect(after).toBe(before);
    const both = withdrawLevel(withdrawLevel(book, OPENING, 'up', last), OPENING, 'down', last);
    expect(before - reserveMicro(both, OPENING)).toBe(level.size - level.cost);
    expect(() => withdrawLevel(book, OPENING, 'up', 99)).toThrow(RangeError);
    expect(() => withdrawLevel(book, quote(book, OPENING, 0, 1n).state, 'up', 0)).toThrow(RangeError);
    expect(() => withdrawLevel(book, quote(book, OPENING, 0, 1n).state, 'down', 0)).not.toThrow();
  });
});

describe('F-219-book-prices: what a taker meets at a position', () => {
  it('F-219-book-prices: the ask and bid are the levels on either side of the position; none at the ends', () => {
    const book = bookForCollateral(100_000_000n, SPEC);
    const { up, down } = reach(book);
    const open = yesPrices(book, 0n);
    expect(open.ask).toBeCloseTo(levelPrice(book.up[0]), 12);
    expect(open.bid).toBeCloseTo(1 - levelPrice(book.down[0]), 12);
    expect((open.ask as number) + (open.bid as number)).toBeCloseTo(1, 12);
    // Inside a level, bid and ask are the level's price.
    const inside = yesPrices(book, 1n);
    expect(inside.ask).toBe(inside.bid);
    expect(yesPrices(book, up).ask).toBeNull();
    expect(yesPrices(book, up).bid).toBeCloseTo(levelPrice(book.up[book.up.length - 1]), 12);
    expect(yesPrices(book, -down).bid).toBeNull();
    expect(yesPrices(book, -down).ask).toBeCloseTo(1 - levelPrice(book.down[book.down.length - 1]), 12);
    // Below the opening price the YES price of a level is one minus its NO price: it rises toward the opening price.
    expect(yesPrices(book, -down).ask as number).toBeLessThan(0.02);
  });

  it('F-219-book-prices: prices never fall as the position rises, and the ask is never below the bid', () => {
    fc.assert(
      fc.property(bookArb, ({ book }) => {
        let last = 0;
        for (const boundary of boundaryPositions(book)) {
          const { ask, bid } = yesPrices(book, boundary);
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

describe('F-219-book-imports: a maker’s maths belongs to the maker', () => {
  it('F-219-book-imports: the module imports only lib/money, not the LMSR (tests/unit/maker-imports.test.ts lists who may)', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'lib', 'book.ts'), 'utf8');
    const specifiers = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(specifiers).toEqual(['@/lib/money']);
  });
});
