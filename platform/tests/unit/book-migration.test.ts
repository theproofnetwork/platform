import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { bForCollateral, boundaryPositions, buildBook, reach } from '@/lib/book';
import { anchorBook, anchorPoint, boundaries } from '@/lib/book-anchor';
import { planBookMigration } from '@/lib/book-migration';
import { bookValue, orderCostMicro } from '@/lib/book-order';
import { decodeFade } from '@/lib/book-fade-params';
import { decodeBook, encodeRecipe } from '@/lib/book-params';
import { costToMicro } from '@/lib/money';
import { cost } from '@/lib/lmsr';

/**
 * Issue #219: an LMSR market moves to the book while it trades, and nothing that holds money changes. The book is
 * anchored at the market's position (`lib/book-anchor.ts`): the boundary nearest to it moves there, and the cash at it
 * is what the maker's account holds. Then the book's value of the market is the pool the LMSR left, within the money
 * check's rounding, and every other boundary is the book's own. The integration test is
 * `tests/integration/book-migration.test.ts`.
 */

const NUM_RUNS = 300;
const B = bForCollateral(100_000_000n); // K = 100, b = 144.27
const BOOK = buildBook(B);
const ENDS = reach(BOOK);

/** What an LMSR market's maker holds for this state: `C(q)` rounded up, plus the rounding of its orders (0 to 3 here). */
const lmsrPool = (q: [bigint, bigint], slack: bigint) => costToMicro(cost([Number(q[0]), Number(q[1])], B)) + slack;
const valueOf = (book: ReturnType<typeof buildBook>, q: [bigint, bigint]) => {
  const v = bookValue(book, q);
  return B * Math.log(2) + Number(v.whole) + Number(v.num) / Number(v.den);
};

const stateArb = fc.record({
  d: fc.bigInt({ min: -ENDS.down, max: ENDS.up }),
  low: fc.bigInt({ min: 0n, max: 500_000_000n }),
  slack: fc.bigInt({ min: 0n, max: 3n }),
});

describe('F-219-migrate: anchoring the book at a position', () => {
  it('moves the nearest boundary to the position, or adds one next to the opening one and the end, and keeps the rest', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: ENDS.up }), fc.boolean(), (x, yes) => {
        const d = yes ? x : -x;
        const side = boundaries(yes ? BOOK.up : BOOK.down);
        const last = side.at.length - 1;
        const { index, insert } = anchorPoint(side.at, x);
        const k = side.at.findIndex((a) => a >= x);
        if (insert) {
          // Only when the nearest boundary is one that never moves: the opening one or the end.
          expect(index).toBe(k);
          const nearest = x - side.at[k - 1] < side.at[k] - x ? k - 1 : k;
          expect([0, last]).toContain(nearest);
        } else {
          expect(index === k || index === k - 1).toBe(true);
          expect(index >= 1 && (index < last || side.at[last] === x)).toBe(true);
          // At most half a level away.
          const level = side.at[k] - side.at[k - 1];
          const away = side.at[index] > x ? side.at[index] - x : x - side.at[index];
          expect(2n * away).toBeLessThanOrEqual(level);
        }
        // The cash of a book anchored at the LMSR's cash there, as a migration sets it.
        const cash = costToMicro(cost([Number(x), 0], B) - cost([0, 0], B));
        const anchored = anchorBook(BOOK, { d, cash });
        const after = boundaries(yes ? anchored.up : anchored.down);
        const expected = { at: [...side.at], cash: [...side.cash] };
        expected.at.splice(index, insert ? 0 : 1, x);
        expected.cash.splice(index, insert ? 0 : 1, cash);
        expect(after).toEqual(expected);
        // The book still ends where it ended; the other side is untouched.
        expect(reach(anchored)).toEqual(ENDS);
        expect(yes ? anchored.down : anchored.up).toBe(yes ? BOOK.down : BOOK.up);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('refuses a position past the book, the opening position and a level that would not be one', () => {
    expect(() => anchorBook(BOOK, { d: ENDS.up + 1n, cash: 0n })).toThrow(RangeError);
    expect(() => anchorBook(BOOK, { d: 0n, cash: 0n })).toThrow(RangeError);
    // A cash below the boundary before it would make a level with a negative cost.
    expect(() => anchorBook(BOOK, { d: BOOK.up[0].size * 3n + 5n, cash: 0n })).toThrow(RangeError);
  });
});

describe('F-219-migrate: the plan of a move', () => {
  it('leaves the book holding what the LMSR left: the value is within the pool and its rounding', () => {
    fc.assert(
      fc.property(stateArb, ({ d, low, slack }) => {
        const q: [bigint, bigint] = d >= 0n ? [low + d, low] : [low, low - d];
        const pool = lmsrPool(q, slack);
        const plan = planBookMigration(B, q, pool);
        const book = decodeBook(plan.params, B);
        const value = valueOf(book, q);
        // Never more than the pool (the money check's floor) ...
        expect(value).toBeLessThanOrEqual(Number(pool) + 0.0005);
        // ... and never further below it than the LMSR's own rounding plus one micro-unit (its ceiling).
        expect(Number(pool) - value).toBeLessThanOrEqual(Number(slack) + 1 + 0.001);
        // The price stays; the boundary that moved was at most half a level away (about 0.05 points).
        expect(plan.price).toBeCloseTo(1 / (1 + Math.exp(-Number(d) / B)), 12);
        expect(plan.snap).toBeLessThan(0.00051);
        // The position is a boundary of the stored book.
        expect(boundaryPositions(book)).toContain(d);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('keeps pricing in the maker’s favour after the move: a round trip from the new state never pays', () => {
    fc.assert(
      fc.property(stateArb, fc.bigInt({ min: 1n, max: 5_000_000n }), fc.constantFrom(0, 1), (s, n, index) => {
        const q: [bigint, bigint] = s.d >= 0n ? [s.low + s.d, s.low] : [s.low, s.low - s.d];
        const book = decodeBook(planBookMigration(B, q, lmsrPool(q, s.slack)).params, B);
        const after: [bigint, bigint] = [q[0], q[1]];
        after[index] += n;
        const d = after[0] - after[1];
        if (d > ENDS.up || -d > ENDS.down) return;
        const there = orderCostMicro(book, q, index, n);
        const back = orderCostMicro(book, after, index, -n);
        expect(there + back).toBeGreaterThanOrEqual(0n);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('takes a position a micro-share or two from a boundary, the opening one and the ends included', () => {
    const at = boundaryPositions(BOOK);
    const near = [...at.slice(0, 4), ...at.slice(at.length / 2 - 3, at.length / 2 + 4), ...at.slice(-4)];
    for (const boundary of near) {
      for (const step of [-2n, -1n, 0n, 1n, 2n]) {
        const d = boundary + step;
        if (d > ENDS.up || -d > ENDS.down) continue;
        for (const low of [0n, 3n]) {
          const q: [bigint, bigint] = d >= 0n ? [low + d, low] : [low, low - d];
          const pool = lmsrPool(q, 0n);
          const book = decodeBook(planBookMigration(B, q, pool).params, B);
          expect(valueOf(book, q)).toBeLessThanOrEqual(Number(pool) + 0.0005);
        }
      }
    }
  });

  it('stores the plain recipe at 50%, and refuses a price past 99% or below 1%', () => {
    const q: [bigint, bigint] = [7_000_000n, 7_000_000n];
    const plan = planBookMigration(B, q, lmsrPool(q, 0n));
    expect(plan.params).toBe(encodeRecipe());
    expect([plan.anchor, plan.snap, plan.snappedFrom]).toEqual([null, 0, null]);
    expect(() => planBookMigration(B, [ENDS.up + 1n, 0n], lmsrPool([ENDS.up + 1n, 0n], 0n))).toThrow(/99%/);
    expect(() => planBookMigration(B, [0n, ENDS.down + 1n], lmsrPool([0n, ENDS.down + 1n], 0n))).toThrow(/99%/);
  });

  it('refuses when the maker holds less than the book needs', () => {
    const q: [bigint, bigint] = [50_000_000n, 0n];
    expect(() => planBookMigration(B, q, lmsrPool(q, 0n) - 5n)).toThrow(/needs/);
  });

  it('stores the anchor in a form that reads back to the same book (version 3)', () => {
    const q: [bigint, bigint] = [12_345_678n, 0n];
    const plan = planBookMigration(B, q, lmsrPool(q, 0n));
    expect(JSON.parse(plan.params)).toMatchObject({ v: 3, at: '12345678' });
    expect(plan.anchor).not.toBeNull();
    expect(decodeBook(plan.params, B)).toEqual(anchorBook(BOOK, plan.anchor!));
    // The fade reads it as its one layer, the anchored levels (`lib/book-fade-params.ts`).
    const layer = decodeFade(plan.params, B).layers[0];
    expect([layer.up, layer.down]).toEqual([anchorBook(BOOK, plan.anchor!).up, BOOK.down]);
    expect(() => decodeBook(plan.params.replace('"at":"12345678"', '"at":"x"'), B)).toThrow(RangeError);
  });
});
