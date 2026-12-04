import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { bForCollateral, boundaryPositions, buildBook, orderRoom, reach } from '@/lib/book';
import { orderCostMicro } from '@/lib/book-order';
import { decodeBook, encodeBook, encodeRecipe } from '@/lib/book-params';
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

/** The stored levels of the platform's book with a cap of `max` levels for one order. */
const paramsWith = (max: number): string => encodeBook(buildBook(b, { maxLevels: max }));
/** A cap beyond the 980 levels of the whole book: only its end stops an order. */
const NO_CAP = 980;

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
      { numRuns: 20 },
    );
    // The platform's book: 0.1% levels, 490 on each side, and no cap for one order.
    const stored = JSON.parse(encodeBook(buildBook(b))) as { max?: number; up: unknown[]; down: unknown[] };
    expect(stored.up).toHaveLength(490);
    expect(stored.down).toHaveLength(490);
    expect(stored.max).toBeUndefined();
    // A cap that was chosen, and a book from before there was one (no cap), come back as they were.
    const capped = buildBook(b, { maxLevels: 7 });
    expect(decodeBook(encodeBook(capped), b).maxLevels).toBe(7);
    expect(decodeBook(JSON.stringify({ ...stored, max: undefined }), b).maxLevels).toBeUndefined();
  });

  it('F-219-book-maker-params-refuse: text that is not what was stored is refused, with a reason', () => {
    const good = JSON.parse(encodeBook(buildBook(b))) as { v: number; max: number; up: string[][]; down: string[][] };
    const bad: [string, unknown][] = [
      ['a cap of 0 levels', { ...good, max: 0 }],
      ['a cap that is not a whole number', { ...good, max: 2.5 }],
      ['a cap that is text', { ...good, max: '250' }],
      ['a cap beyond any book', { ...good, max: 1_001 }],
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
    expect(opened.params).toBe(encodeRecipe());
    // The recipe builds the levels that were stored whole before: the same integers, and the same cap.
    expect(decodeBook(opened.params!, opened.b)).toEqual(decodeBook(encodeBook(buildBook(opened.b)), opened.b));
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
    // A cap beyond the whole book: only its end stops an order.
    const state = bookMaker.stateOf(opened.b, [0n, 0n], paramsWith(NO_CAP));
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
      expect(run).toThrow('the book ends at 99% and 1%');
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

  it('F-219-book-maker-cap: a book that was stored with a cap (before it was removed) still keeps it: one order takes a piece of at most 250 levels, counted from where the position is, and a bigger one says how much it may take', () => {
    const opened = bookMaker.open(K);
    const levels = decodeBook(opened.params!, opened.b);
    // The 981 level boundaries from 1% to 99%, the opening in the middle: 250 levels are 250 steps of 0.1%.
    const at = boundaryPositions(levels);
    const n = levels.down.length;
    expect(at).toHaveLength(2 * n + 1);
    const state = (q: [bigint, bigint]) => bookMaker.stateOf(opened.b, q, paramsWith(250));
    const text = (micro: bigint) => `${micro / M}.${((micro % M) / 10_000n).toString().padStart(2, '0')}`;

    // From the opening: 250 levels up or down, 75% or 25% for the side that moved (so the same shares either way).
    const open = state([0n, 0n]);
    const room = at[n + 250];
    expect(room).toBe(-at[n - 250]);
    for (const [index, direction] of [
      [0, 'buy'],
      [1, 'buy'],
      [0, 'sell'],
      [1, 'sell'],
    ] as const) {
      const end = bookMaker.limit!(open, index, direction);
      expect(end.sharesMicro).toBe(direction === 'buy' ? room : -room);
      expect(end.priceAfter).toBeCloseTo(direction === 'buy' ? 0.75 : 0.25, 3);
    }
    expect(() => bookMaker.quote(open, 0, room)).not.toThrow();
    const over = () => bookMaker.quote(open, 0, room + 1n);
    expect(over).toThrow(expect.objectContaining({ code: 'invalid_size' }));
    expect(over).toThrow(
      `one order takes a piece of at most 250 price levels: from here at most ${text(room)} shares of YES can be bought in one order, which takes its price to 75.0%`,
    );
    expect(over).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ maxSharesMicro: room.toString() }) }),
    );

    // Inside a level, that level counts: the rest of it and 249 more.
    const inside = at[n + 10] + 123n;
    expect(bookMaker.limit!(state([inside, 0n]), 0, 'buy').sharesMicro).toBe(at[n + 10 + 250] - inside);
    expect(bookMaker.limit!(state([inside, 0n]), 0, 'sell').sharesMicro).toBe(-(inside - at[n + 11 - 250]));
    // Across the opening, the levels of both sides: from 100 levels up, a sale of YES takes those and 150 below it.
    const above = at[n + 100];
    expect(bookMaker.limit!(state([above, 0n]), 0, 'sell').sharesMicro).toBe(-(above - at[n - 150]));
    expect(() => bookMaker.quote(state([above, 0n]), 0, at[n - 150] - above)).not.toThrow();
    expect(() => bookMaker.quote(state([above, 0n]), 0, at[n - 150] - above - 1n)).toThrow('250 price levels');

    // The end of the book is nearer than 250 levels: it says so, not the cap.
    const near = state([at[2 * n - 5], 0n]);
    expect(bookMaker.limit!(near, 0, 'buy').sharesMicro).toBe(at[2 * n] - at[2 * n - 5]);
    expect(() => bookMaker.quote(near, 0, at[2 * n] - at[2 * n - 5] + 1n)).toThrow('the book ends at 99% and 1%');
  });

  it('F-219-book-maker-whole-book: with no cap one order may walk the whole book, and is refused only past 99% and 1%', () => {
    const opened = bookMaker.open(K);
    const { up, down } = reach(decodeBook(opened.params!, opened.b));
    const open = bookMaker.stateOf(opened.b, [0n, 0n], opened.params);
    expect(() => bookMaker.quote(open, 0, up)).not.toThrow();
    expect(() => bookMaker.quote(open, 0, up + 1n)).toThrow('the book ends at 99% and 1%');
    expect(() => bookMaker.quote(open, 0, -down)).not.toThrow();
    expect(() => bookMaker.quote(open, 0, -down - 1n)).toThrow('the book ends at 99% and 1%');
  });

  it('F-219-book-maker-limit: the largest order of a kind that works is named, and it is the edge: one micro-share more is refused, saying so', () => {
    const opened = bookMaker.open(K);
    const { up, down } = reach(decodeBook(opened.params!, opened.b));
    const at = (q: [bigint, bigint], max = NO_CAP) => bookMaker.stateOf(opened.b, q, paramsWith(max));
    const text = (micro: bigint) => `${micro / M}.${((micro % M) / 10_000n).toString().padStart(2, '0')}`;

    // With no cap: from the opening a buy of YES or a sale of NO goes up to 99%, a buy of NO or a sale of YES down to 1%.
    const open = at([0n, 0n]);
    expect(bookMaker.limit!(open, 0, 'buy').sharesMicro).toBe(up);
    expect(bookMaker.limit!(open, 1, 'sell').sharesMicro).toBe(-up);
    expect(bookMaker.limit!(open, 1, 'buy').sharesMicro).toBe(down);
    expect(bookMaker.limit!(open, 0, 'sell').sharesMicro).toBe(-down);
    // The price after it is the outcome's own: 99% for the side bought up to the end, 1% for the one sold down to it.
    expect(bookMaker.limit!(open, 0, 'buy').priceAfter).toBeCloseTo(0.99, 3);
    expect(bookMaker.limit!(open, 1, 'buy').priceAfter).toBeCloseTo(0.99, 3);
    expect(bookMaker.limit!(open, 0, 'sell').priceAfter).toBeCloseTo(0.01, 3);

    // From any state, with a cap of 40 levels, the platform's 250, and none: the limit is taken, and a micro-share more
    // is refused with the limit in the message and details, and the reason that stopped it.
    fc.assert(
      fc.property(
        fc.constantFrom(40, 250, NO_CAP),
        fc.array(fc.record({ index: fc.constantFrom(0, 1), size: fc.integer({ min: 1, max: 400_000_000 }) }), {
          maxLength: 4,
        }),
        fc.constantFrom(0, 1),
        fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
        (cap, orders, index, direction) => {
          let q: [bigint, bigint] = [0n, 0n];
          for (const o of orders) {
            const size = BigInt(o.size);
            if (size > bookMaker.limit!(at(q, cap), o.index, 'buy').sharesMicro) continue;
            q = o.index === 0 ? [q[0] + size, q[1]] : [q[0], q[1] + size];
          }
          const state = at(q, cap);
          const end = bookMaker.limit!(state, index, direction);
          const sign = direction === 'buy' ? 1n : -1n;
          expect(end.sharesMicro * sign >= 0n).toBe(true);
          if (end.sharesMicro !== 0n) expect(() => bookMaker.quote(state, index, end.sharesMicro)).not.toThrow();
          const over = end.sharesMicro + sign;
          let refused: EngineError | null = null;
          try {
            bookMaker.quote(state, index, over);
          } catch (err) {
            refused = err as EngineError;
          }
          expect(refused).toBeInstanceOf(EngineError);
          expect(refused!.code).toBe('invalid_size');
          expect(refused!.details).toEqual({
            sharesMicro: over.toString(),
            maxSharesMicro: end.sharesMicro.toString(),
            priceAfter: end.priceAfter,
          });
          const room = end.sharesMicro < 0n ? -end.sharesMicro : end.sharesMicro;
          const by = orderRoom(decodeBook(paramsWith(cap), opened.b), q[0] - q[1], index, direction).by;
          expect(refused!.message).toContain(by === 'cap' ? `${cap} price levels` : '99% and 1%');
          expect(refused!.message).toContain(room === 0n ? 'no more' : `at most ${text(room)} shares`);
        },
      ),
      { numRuns: 150 },
    );

    // In words, from the opening: the shares it still takes and where the price ends.
    expect(() => bookMaker.quote(open, 0, up + 900n * M)).toThrow(
      `at most ${text(up)} shares of YES can be bought in one order, which takes its price to 99.0%`,
    );
  });
});
