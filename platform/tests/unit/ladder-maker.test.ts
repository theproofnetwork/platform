import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { bForCollateral, buildLadder, reach } from '@/lib/ladder';
import { orderCostMicro } from '@/lib/ladder-order';
import { decodeLadder, encodeLadder } from '@/lib/ladder-params';
import { LADDER_UI } from '@/lib/ladder-ui';
import { EngineError } from '@/server/errors';
import { getMaker, makerTypes } from '@/server/makers';
import { LADDER_TYPE, ladder as ladderMaker } from '@/server/makers/ladder';

/**
 * Issue #219, step 7 of `specs/market-maker.md` (section 9): the ladder as a market maker, without a database. The
 * rungs a market stores (`lib/ladder-params.ts`), the maker that prices from them and what it refuses. The conformance
 * of every maker to the contract is `tests/unit/maker-conformance.test.ts`; a market on a database is
 * `tests/integration/ladder-maker.test.ts`.
 */

const K = 100_000_000n;
const M = 1_000_000n;
const b = bForCollateral(K);

describe('the ladder maker (issue #219)', () => {
  it('F-219-ladder-maker-params-roundtrip: the rungs a market stores come back as they were, as integers', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 10_000_000n, max: 5_000_000_000n }), (collateral) => {
        const built = buildLadder(bForCollateral(collateral));
        const text = encodeLadder(built);
        // Only digits in strings: nothing a runtime could read back differently.
        expect(text).toMatch(/^\{"v":1,"up":\[(\["\d+","\d+"\],?)+\],"down":\[(\["\d+","\d+"\],?)+\]\}$/);
        expect(decodeLadder(text, built.b)).toEqual(built);
      }),
      { numRuns: 50 },
    );
    expect(JSON.parse(encodeLadder(buildLadder(b))).up).toHaveLength(49);
  });

  it('F-219-ladder-maker-params-refuse: text that is not what was stored is refused, with a reason', () => {
    const good = JSON.parse(encodeLadder(buildLadder(b))) as { v: number; up: string[][]; down: string[][] };
    const bad: [string, unknown][] = [
      ['not json', '{nope'],
      ['no object', 'null'],
      ['a version it does not know', { ...good, v: 2 }],
      ['no rungs', { v: 1, up: [], down: 'x' }],
      ['a rung with a size of 0', { ...good, up: [['0', '0'], ...good.up] }],
      ['a rung that costs more than a share', { ...good, up: [['10', '11']] }],
      ['a negative number', { ...good, up: [['-5', '1']] }],
      ['a decimal', { ...good, up: [['5.5', '1']] }],
      ['an exponent', { ...good, up: [['1e3', '1']] }],
      ['a number too large for a micro-unit', { ...good, up: [['1' + '0'.repeat(20), '1']] }],
      ['a rung of three', { ...good, up: [['1', '1', '1']] }],
      ['too many rungs', { ...good, up: Array.from({ length: 1_001 }, () => ['1', '1']) }],
    ];
    for (const [what, value] of bad) {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      expect(() => decodeLadder(text, b), what).toThrow(RangeError);
    }
  });

  it('F-219-ladder-maker-opens: it opens with the LMSR’s size for the collateral and the rungs of that size, and no state is bigger than the collateral', () => {
    const opened = ladderMaker.open(K);
    expect(opened.b).toBe(bForCollateral(K));
    expect(opened.params).toBe(encodeLadder(buildLadder(opened.b)));
    const state = ladderMaker.stateOf(opened.b, [0n, 0n], opened.params);
    expect(ladderMaker.poolMicro(state)).toBe(K);
    expect(ladderMaker.maxLossMicro(opened.b) <= K).toBe(true);
    expect(makerTypes()).toContain(LADDER_TYPE);
    expect(getMaker(LADDER_TYPE)).toBe(ladderMaker);
    expect(ladderMaker.ui).toBe(LADDER_UI);
  });

  it('F-219-ladder-maker-quote: it charges what the integer order cost says, from the stored rungs, and the pool follows', () => {
    const opened = ladderMaker.open(K);
    const rungs = decodeLadder(opened.params!, opened.b);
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
          let pool = ladderMaker.poolMicro(ladderMaker.stateOf(opened.b, q, opened.params));
          let cash = K;
          for (const o of orders) {
            const state = ladderMaker.stateOf(opened.b, q, opened.params);
            const priced = ladderMaker.quote(state, o.index, BigInt(o.size));
            expect(priced.costMicro).toBe(orderCostMicro(rungs, q, o.index, BigInt(o.size)));
            cash += priced.costMicro;
            q = o.index === 0 ? [q[0] + BigInt(o.size), q[1]] : [q[0], q[1] + BigInt(o.size)];
            pool = ladderMaker.poolMicro(ladderMaker.stateOf(opened.b, q, opened.params));
            // Clause 1 of the contract: the cash is the value, rounded up once for each order.
            expect(cash >= pool && cash - pool <= BigInt(orders.length + 1)).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('F-219-ladder-maker-refuses: past the last rung it says invalid_size; an unreadable rung list says invalid_market', () => {
    const opened = ladderMaker.open(K);
    const { up, down } = reach(decodeLadder(opened.params!, opened.b));
    const state = ladderMaker.stateOf(opened.b, [0n, 0n], opened.params);
    expect(() => ladderMaker.quote(state, 0, up)).not.toThrow();
    expect(() => ladderMaker.quote(state, 1, down)).not.toThrow();
    for (const [index, size] of [
      [0, up + 1n],
      [1, down + 1n],
      [0, 10n * up],
    ] as const) {
      const run = () => ladderMaker.quote(state, index, size);
      expect(run).toThrow(EngineError);
      expect(run).toThrow(expect.objectContaining({ code: 'invalid_size' }));
    }
    // A zero order costs nothing and asks nothing of the rungs.
    expect(ladderMaker.quote(state, 0, 0n).costMicro).toBe(0n);
    // Two outcomes of one market with a ladder that is not readable.
    const broken = ladderMaker.stateOf(opened.b, [0n, 0n], '{broken');
    expect(() => ladderMaker.quote(broken, 0, 1n * M)).toThrow(expect.objectContaining({ code: 'invalid_market' }));
    expect(() => ladderMaker.valueMicro(broken)).toThrow(expect.objectContaining({ code: 'invalid_market' }));
  });

  it('F-219-ladder-maker-value: a position past the last rung is valued at one a share, so the pool still covers every claim', () => {
    const opened = ladderMaker.open(K);
    const { up } = reach(decodeLadder(opened.params!, opened.b));
    const at = ladderMaker.stateOf(opened.b, [up, 0n], opened.params);
    const past = ladderMaker.stateOf(opened.b, [up + 5n * M, 0n], opened.params);
    expect(ladderMaker.poolMicro(past) - ladderMaker.poolMicro(at)).toBe(5n * M);
    expect(ladderMaker.poolMicro(at) >= up).toBe(true);
  });
});
