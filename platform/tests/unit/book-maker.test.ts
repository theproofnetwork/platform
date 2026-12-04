import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { bForCollateral, buildBook, reach } from '@/lib/book';
import { orderCostMicro } from '@/lib/book-order';
import { decodeBook, encodeBook } from '@/lib/book-params';
import { BOOK_UI } from '@/lib/book-ui';
import { EngineError } from '@/server/errors';
import { getMaker, makerTypes } from '@/server/makers';
import { BOOK_TYPE, book as bookMaker } from '@/server/makers/book';

/**
 * Issue #219, step 7 of `specs/market-maker.md` (section 9): the book as a market maker, without a database. The
 * levels a market stores (`lib/book-params.ts`), the maker that prices from them and what it refuses. The conformance
 * of every maker to the contract is `tests/unit/maker-conformance.test.ts`; a market on a database is
 * `tests/integration/book-maker.test.ts`.
 */

const K = 100_000_000n;
const M = 1_000_000n;
const b = bForCollateral(K);

describe('the book maker (issue #219)', () => {
  it('F-219-book-maker-params-roundtrip: the levels a market stores come back as they were, as integers', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 10_000_000n, max: 5_000_000_000n }), (collateral) => {
        const built = buildBook(bForCollateral(collateral));
        const text = encodeBook(built);
        // Only digits in strings: nothing a runtime could read back differently.
        expect(text).toMatch(/^\{"v":1,"up":\[(\["\d+","\d+"\],?)+\],"down":\[(\["\d+","\d+"\],?)+\]\}$/);
        expect(decodeBook(text, built.b)).toEqual(built);
      }),
      { numRuns: 50 },
    );
    expect(JSON.parse(encodeBook(buildBook(b))).up).toHaveLength(49);
  });

  it('F-219-book-maker-params-refuse: text that is not what was stored is refused, with a reason', () => {
    const good = JSON.parse(encodeBook(buildBook(b))) as { v: number; up: string[][]; down: string[][] };
    const bad: [string, unknown][] = [
      ['not json', '{nope'],
      ['no object', 'null'],
      ['a version it does not know', { ...good, v: 2 }],
      ['no levels', { v: 1, up: [], down: 'x' }],
      ['a level with a size of 0', { ...good, up: [['0', '0'], ...good.up] }],
      ['a level that costs more than a share', { ...good, up: [['10', '11']] }],
      ['a negative number', { ...good, up: [['-5', '1']] }],
      ['a decimal', { ...good, up: [['5.5', '1']] }],
      ['an exponent', { ...good, up: [['1e3', '1']] }],
      ['a number too large for a micro-unit', { ...good, up: [['1' + '0'.repeat(20), '1']] }],
      ['a level of three', { ...good, up: [['1', '1', '1']] }],
      ['too many levels', { ...good, up: Array.from({ length: 1_001 }, () => ['1', '1']) }],
    ];
    for (const [what, value] of bad) {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      expect(() => decodeBook(text, b), what).toThrow(RangeError);
    }
  });

  it('F-219-book-maker-opens: it opens with the LMSR’s size for the collateral and the levels of that size, and no state is bigger than the collateral', () => {
    const opened = bookMaker.open(K);
    expect(opened.b).toBe(bForCollateral(K));
    expect(opened.params).toBe(encodeBook(buildBook(opened.b)));
    const state = bookMaker.stateOf(opened.b, [0n, 0n], opened.params);
    expect(bookMaker.poolMicro(state)).toBe(K);
    expect(bookMaker.maxLossMicro(opened.b) <= K).toBe(true);
    expect(makerTypes()).toContain(BOOK_TYPE);
    expect(getMaker(BOOK_TYPE)).toBe(bookMaker);
    expect(bookMaker.ui).toBe(BOOK_UI);
  });

  it('F-219-book-maker-quote: it charges what the integer order cost says, from the stored levels, and the pool follows', () => {
    const opened = bookMaker.open(K);
    const levels = decodeBook(opened.params!, opened.b);
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            index: fc.constantFrom(0, 1),
            size: fc.integer({ min: 1, max: 80_000_000 }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        (orders) => {
          let q: [bigint, bigint] = [0n, 0n];
          let pool = bookMaker.poolMicro(bookMaker.stateOf(opened.b, q, opened.params));
          let cash = K;
          for (const o of orders) {
            const state = bookMaker.stateOf(opened.b, q, opened.params);
            const priced = bookMaker.quote(state, o.index, BigInt(o.size));
            expect(priced.costMicro).toBe(orderCostMicro(levels, q, o.index, BigInt(o.size)));
            cash += priced.costMicro;
            q = o.index === 0 ? [q[0] + BigInt(o.size), q[1]] : [q[0], q[1] + BigInt(o.size)];
            pool = bookMaker.poolMicro(bookMaker.stateOf(opened.b, q, opened.params));
            // Clause 1 of the contract: the cash is the value, rounded up once for each order.
            expect(cash >= pool && cash - pool <= BigInt(orders.length + 1)).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('F-219-book-maker-refuses: past the last level it says invalid_size; an unreadable level list says invalid_market', () => {
    const opened = bookMaker.open(K);
    const { up, down } = reach(decodeBook(opened.params!, opened.b));
    const state = bookMaker.stateOf(opened.b, [0n, 0n], opened.params);
    expect(() => bookMaker.quote(state, 0, up)).not.toThrow();
    expect(() => bookMaker.quote(state, 1, down)).not.toThrow();
    for (const [index, size] of [
      [0, up + 1n],
      [1, down + 1n],
      [0, 10n * up],
    ] as const) {
      const run = () => bookMaker.quote(state, index, size);
      expect(run).toThrow(EngineError);
      expect(run).toThrow(expect.objectContaining({ code: 'invalid_size' }));
    }
    // A zero order costs nothing and asks nothing of the levels.
    expect(bookMaker.quote(state, 0, 0n).costMicro).toBe(0n);
    // Two outcomes of one market with a book that is not readable.
    const broken = bookMaker.stateOf(opened.b, [0n, 0n], '{broken');
    expect(() => bookMaker.quote(broken, 0, 1n * M)).toThrow(expect.objectContaining({ code: 'invalid_market' }));
    expect(() => bookMaker.valueMicro(broken)).toThrow(expect.objectContaining({ code: 'invalid_market' }));
  });

  it('F-219-book-maker-value: a position past the last level is valued at one a share, so the pool still covers every claim', () => {
    const opened = bookMaker.open(K);
    const { up } = reach(decodeBook(opened.params!, opened.b));
    const at = bookMaker.stateOf(opened.b, [up, 0n], opened.params);
    const past = bookMaker.stateOf(opened.b, [up + 5n * M, 0n], opened.params);
    expect(bookMaker.poolMicro(past) - bookMaker.poolMicro(at)).toBe(5n * M);
    expect(bookMaker.poolMicro(at) >= up).toBe(true);
  });
});
