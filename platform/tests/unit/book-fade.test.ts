import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { bookForCollateral, maxLossMicro, reserveMicro, type Book, type Level } from '@/lib/book';
import { orderCostMicro } from '@/lib/book-order';
import {
  FADE_RULE_DEFAULTS,
  MIN_MAX_LAYERS,
  NO_DEPTH,
  NO_STEPS,
  effectiveRule,
  fadeNumbers,
  levelKey,
  levelTicks,
  publicLevels,
  referenceTicks,
  staleCostMicro,
  stepFade,
  validRule,
  withinBudget,
  type FadeRule,
  type RealDepth,
  type StepInput,
} from '@/lib/book-fade';
import { decodeFade, encodeFade, positionLayerZero, stateOfBook } from '@/lib/book-fade-params';
import {
  buildLayer,
  budgetOf,
  capacityOf,
  depthForReserve,
  layerCash,
  layerForReserve,
  layerReserve,
  lossNow,
  offersOf,
  poolExact,
  poolMicro,
  positionsConsistent,
  quoteLayers,
  ratCeil,
  ratSub,
  worstLoss,
  type Layer,
  type Shares,
} from '@/lib/book-layers';
import { BeyondBookError } from '@/lib/book-order';

/**
 * Issue #219, step 10 of `specs/market-maker.md` (section 9): the reversible fade of the book, held to what 7.1 claims, on
 * random sequences of orders and fades, with no database. The database half (the hook in the order's transaction, the
 * settings, the admin read, resolve and void of a faded market) is `tests/integration/book-fade.test.ts`.
 */

const NUM_RUNS = 120;
const K = 100_000_000n;
const book: Book = bookForCollateral(K);
const B = book.b;
const BUDGET = budgetOf(B);
const layerZero = (): Layer => stateOfBook(book).layers[0];
const NO_REST: Record<string, number> = {};
// With the re-anchor on: these tests are of the re-anchor itself (it is off in the default rule, `book-fade-anchor.test.ts`).
const RULE: FadeRule = {
  ...FADE_RULE_DEFAULTS,
  bandTicks: 5,
  inPct: 50,
  staleCostMaxPct: 10,
  holdMs: 0,
  reanchor: true,
};
/** The default rule (the whole side, out at 125% and in at 75%), with no hold. */
const GRADUAL: FadeRule = { ...FADE_RULE_DEFAULTS, staleCostMaxPct: 10, holdMs: 0, reanchor: true };

/**
 * Real depth of `pct` percent of b* on each side of 50%: a bid at 49 and an ask at 51, each of the size whose depth as a
 * `b` over the 10 percent the rule looks at (`depthAsB`, p(1-p) = 1/4 at 50%) is that share of b*.
 */
function pctDepth(pct: number): RealDepth {
  const size = BigInt(Math.round(((pct / 100) * B * 0.1) / 0.25));
  return { bid: new Map([[49, size]]), ask: new Map([[51, size]]) };
}

/** Real depth of `mult` times a level's size on both sides, at every whole percent from `from` to `to`. */
function depthOf(mult: number, from: number, to: number, size: bigint = book.up[0].size): RealDepth {
  const bid = new Map<number, bigint>();
  const ask = new Map<number, bigint>();
  const each = (BigInt(Math.round(mult * 1000)) * size) / 1000n;
  for (let tick = from; tick <= to; tick += 1) {
    if (each > 0n) {
      bid.set(tick, each);
      ask.set(tick, each);
    }
  }
  return { bid, ask };
}

/** Real bids at the ticks `bids` and real asks at `asks` (both inclusive), `mult` times a level's size at each. */
function split(mult: number, bids: [number, number], asks: [number, number]): RealDepth {
  return { bid: depthOf(mult, bids[0], bids[1]).bid, ask: depthOf(mult, asks[0], asks[1]).ask };
}

/** The layer with its unfilled levels between two whole percents moved to the shelf: a maker after a long fade. */
function shelved(layer: Layer, from: number, to: number): Layer {
  const posted: Record<'up' | 'down', Level[]> = { up: [], down: [] };
  const shelf: Record<'up' | 'down', Level[]> = { up: [...layer.shelf.up], down: [...layer.shelf.down] };
  for (const side of ['up', 'down'] as const) {
    for (const level of layer[side]) {
      const { lo, hi } = levelTicks(level, side);
      (lo >= from && hi <= to ? shelf[side] : posted[side]).push(level);
    }
  }
  return { ...layer, up: posted.up, down: posted.down, shelf };
}

function stepOf(
  layers: readonly Layer[],
  real: RealDepth,
  patch: Partial<StepInput> = {},
): ReturnType<typeof stepFade> {
  return stepFade({ b: B, layers, real, rule: RULE, mode: 'auto', now: 1_000_000, rested: NO_REST, ...patch });
}

const poolOf = (layers: readonly Layer[], q: Shares) => poolMicro(budgetOf(B), layers, q);

/** Whether what a taker meets is best first both ways: YES prices rising going up, falling going down (#219 review). */
function bestFirst(layers: readonly Layer[]): boolean {
  for (const direction of ['up', 'down'] as const) {
    const offers = offersOf(layers, direction);
    for (let i = 1; i < offers.length; i += 1) {
      const prev = offers[i - 1].priceNum * offers[i].priceDen;
      const next = offers[i].priceNum * offers[i - 1].priceDen;
      if (direction === 'up' ? next < prev : next > prev) return false;
    }
  }
  return true;
}
const ZERO: Shares = { yes: 0n, no: 0n };

describe('F-219-fade: the layers', () => {
  it('a book with one layer prices every order as the book of step 7 does', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            index: fc.constantFrom(0, 1),
            buy: fc.boolean(),
            at: fc.double({ min: 0, max: 1, noNaN: true }),
          }),
          { minLength: 1, maxLength: 25 },
        ),
        (moves) => {
          let q: Shares = ZERO;
          let layers: Layer[] = [layerZero()];
          for (const move of moves) {
            const held = move.index === 0 ? q.yes : q.no;
            const room = 5_000_000n;
            const size = 1n + BigInt(Math.floor(move.at * Number(room)));
            const shares = move.buy ? size : -(size < held ? size : held);
            if (shares === 0n) continue;
            const expected = (() => {
              try {
                return orderCostMicro(book, [q.yes, q.no], move.index, shares);
              } catch {
                return null;
              }
            })();
            const got = (() => {
              try {
                return quoteLayers(budgetOf(B), layers, q, move.index, shares);
              } catch (err) {
                if (err instanceof BeyondBookError) return null;
                throw err;
              }
            })();
            expect(got === null).toBe(expected === null);
            if (got === null || expected === null) continue;
            expect(got.costMicro).toBe(expected);
            layers = positionLayerZero(got.layers, got.q);
            q = got.q;
            expect(positionsConsistent(layers, q)).toBe(true);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('the reserve of a layer is the loss at its farther end, whatever the position', () => {
    // Equal to `reserveMicro` of the book, and the loss at every sampled position is within it.
    const small = bookForCollateral(2_000_000n);
    const l: Layer = { ...stateOfBook(small).layers[0] };
    const flat = reserveMicro(small, { d: 0n, cash: 0n });
    expect(layerReserve(l)).toBe(flat);
    // The loss at any position never exceeds it.
    let d = -[...small.down].reduce((s, x) => s + x.size, 0n);
    const top = [...small.up].reduce((s, x) => s + x.size, 0n);
    const step = (top - d) / 300n || 1n;
    for (; d <= top; d += step) {
      const at: Layer = { ...l, d };
      const loss = (d > 0n ? d : -d) - ratCeil(layerCash(at));
      expect(loss).toBeLessThanOrEqual(layerReserve(l));
    }
  });

  it('the pool of layers follows the pair identity: a redeemed pair takes one unit from each count and one from the pool', () => {
    const layers = [layerZero()];
    const traded = quoteLayers(BUDGET, layers, ZERO, 0, 40_000_000n);
    const next = quoteLayers(BUDGET, traded.layers, traded.q, 1, 25_000_000n);
    const before = poolExact(BUDGET, positionLayerZero(next.layers, next.q), next.q);
    const q2: Shares = { yes: next.q.yes - 7_000_000n, no: next.q.no - 7_000_000n };
    const after = poolExact(BUDGET, positionLayerZero(next.layers, q2), q2);
    expect(ratCeil(ratSub(before, after))).toBe(7_000_000n);
  });

  it('depths add: layers at one anchor offer, level by level, the levels of one book of the summed size', () => {
    const a = buildLayer(0, 100_000_000, 50);
    const c = buildLayer(1, 44_000_000, 50);
    const sum = buildLayer(2, 144_000_000, 50);
    const offers = offersOf([a, c], 'up');
    // The merged offers at one price are the two layers' levels; their sizes and costs add to the summed book's, to rounding.
    for (let i = 0; i < sum.up.length; i += 1) {
      const pair = offers.slice(2 * i, 2 * i + 2);
      expect(pair).toHaveLength(2);
      const size = pair[0].sizeMicro + pair[1].sizeMicro;
      expect(Number(size - sum.up[i].size)).toBeGreaterThanOrEqual(-2);
      expect(Number(size - sum.up[i].size)).toBeLessThanOrEqual(2);
    }
    // And a buy of x shares costs the same on both layers as on the summed one, to a micro-unit a level.
    const x = 30_000_000n;
    const both = quoteLayers(0n, [a, c], ZERO, 0, x).costMicro;
    const one = quoteLayers(0n, [sum], ZERO, 0, x).costMicro;
    expect(Number(both - one)).toBeGreaterThanOrEqual(-10);
    expect(Number(both - one)).toBeLessThanOrEqual(10);
  });

  it('a layer anchored at p with a reserve R has a worst loss of R: brute force over every position', () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 98 }), fc.bigInt({ min: 2_000_000n, max: 90_000_000n }), (anchor, r) => {
        const layer = layerForReserve(1, r, anchor);
        expect(layer).not.toBeNull();
        const l = layer!;
        const worst = layerReserve(l);
        expect(worst).toBeLessThanOrEqual(r);
        // Equal to R to within the rounding of the levels (a micro-unit or so a level, 98 levels).
        expect(Number(r - worst)).toBeLessThanOrEqual(200 + Number(r) * 1e-6);
        // By brute force: the loss at every position along the layer, in both directions, from its anchor.
        const up = l.up.reduce((s, x) => s + x.size, 0n);
        const down = l.down.reduce((s, x) => s + x.size, 0n);
        let max = 0n;
        const stepSize = (up + down) / 200n || 1n;
        for (let d = -down; d <= up; d += stepSize) {
          const at: Layer = { ...l, d };
          const loss = (d > 0n ? d : -d) - ratCeil(layerCash(at));
          if (loss > max) max = loss;
        }
        expect(max).toBeLessThanOrEqual(worst);
        // The ends are where it is reached.
        expect(max).toBeGreaterThanOrEqual(worst - worst / 20n);
      }),
      { numRuns: 60 },
    );
  });

  it('the spec formula, b = R / ln(1 / min(p, 1 - p)), has a worst loss of R as the price goes to 1 (the continuous layer)', () => {
    for (const anchor of [10, 30, 50, 60, 80, 90]) {
      const r = 15_200_000n;
      const p = anchor / 100;
      const b = Number(r) / Math.log(1 / Math.min(p, 1 - p));
      // The loss moving from p to `end`: b·ln(end / p) up, b·ln((1 - end) ... ) down; the larger tends to R.
      const up = b * Math.log((1 - 1e-12) / p);
      const down = b * Math.log((1 - 1e-12) / (1 - p));
      expect(Math.max(up, down)).toBeCloseTo(Number(r), -2);
      // The layer posted, cut at 99%, is sized to the cut: a little deeper than the spec's, with the same worst loss.
      expect(depthForReserve(r, Math.min(98, Math.max(2, anchor)))).toBeGreaterThan(b * 0.99);
    }
  });
});

describe('F-219-fade: what a stale return costs', () => {
  it('b·KL matches the numbers of 7.1: 2.9 / 11.9 / 27.8 / 53.1 for a book at 60 / 70 / 80 / 90% against a maker at 50%', () => {
    const k = (p: number) => staleCostMicro(B, p, 0.5) / 1e6;
    expect(k(0.6)).toBeCloseTo(2.9, 1);
    expect(k(0.7)).toBeCloseTo(11.9, 1);
    expect(k(0.8)).toBeCloseTo(27.8, 1);
    expect(k(0.9)).toBeCloseTo(53.1, 1);
  });

  it('is the most an arbitrageur who knows the book price takes from the stale levels, by brute force', () => {
    for (const [pBook, anchorAt] of [
      [0.6, 0],
      [0.7, 0],
      [0.8, 0],
      [0.62, 30_000_000],
    ] as const) {
      // The maker at a position `d0`, its levels as they were; an arbitrageur sells the shares worth `pBook` to it.
      let layers: Layer[] = [layerZero()];
      let q: Shares = ZERO;
      if (anchorAt > 0) {
        const moved = quoteLayers(BUDGET, layers, q, 0, BigInt(anchorAt));
        layers = positionLayerZero(moved.layers, moved.q);
        q = moved.q;
      }
      const pMaker = 1 / (1 + Math.exp(-Number(layers[0].d) / B));
      // Brute force: buy x shares, x from 0 to the end of the book in a fine grid; the gain is the book's price × x − cost.
      let best = 0;
      const grid = 400;
      const room = Number(capacityOf(layers, 'up'));
      for (let i = 1; i <= grid; i += 1) {
        const x = BigInt(Math.round((room * i) / grid));
        let cost: bigint;
        try {
          cost = quoteLayers(BUDGET, layers, q, 0, x).costMicro;
        } catch {
          continue;
        }
        best = Math.max(best, pBook * Number(x) - Number(cost));
      }
      const closed = staleCostMicro(B, pBook, pMaker);
      // From a level boundary the book's chord lies on or above the curve, so the arbitrageur gains a little less than the
      // curve's `b·KL`; from the middle of a level the maker holds the chord's surplus there (at most 0.13 credits at `K = 100`).
      expect(best).toBeLessThanOrEqual(closed * (1 + 1e-9) + 130_000);
      expect(best).toBeGreaterThanOrEqual(closed * 0.97 - 50_000);
    }
  });
});

describe('F-219-fade: the rule', () => {
  it('F-219-fade-min-layers: maxLayers is at least 3, so a consolidation leaves room for a fresh layer', () => {
    expect(MIN_MAX_LAYERS).toBe(3);
    for (const maxLayers of [0, 1, 2, 2.5]) {
      expect(validRule({ ...FADE_RULE_DEFAULTS, maxLayers }), String(maxLayers)).toBe(false);
      expect(effectiveRule({ maxLayers }).maxLayers).toBe(3);
    }
    expect(validRule({ ...FADE_RULE_DEFAULTS, maxLayers: 3 })).toBe(true);
    expect(effectiveRule({ maxLayers: 6 }).maxLayers).toBe(6);
    expect(effectiveRule().maxLayers).toBe(FADE_RULE_DEFAULTS.maxLayers);
  });

  it('a book with no real orders never fades, and never comes back from nothing', () => {
    const step = stepOf([layerZero()], NO_DEPTH);
    expect(step.events).toEqual([]);
    expect(step.layers[0].up).toEqual(book.up);
    expect(step.layers[0].down).toEqual(book.down);
  });

  it('F-219-fade-gradual: the quoted size steps down a quarter at a time as the depth grows, and back up as it falls', () => {
    // Real depth of `pct` percent of b* on each side, the thresholds 31/62/94/125% out and 19/38/56/75% in.
    let layers: Layer[] = [layerZero()];
    let steps = NO_STEPS;
    const quoted = (side: 'up' | 'down') => layers.reduce((n, l) => n + l[side].length, 0) / book[side].length;
    const walk: [number, number][] = [
      [10, 0],
      [40, 1],
      [70, 2],
      [100, 3],
      [130, 4],
      // Down: nothing moves until the depth is under a step's share of inPct (hysteresis), then one step at a time.
      [80, 4],
      [70, 3],
      [57, 3],
      [50, 2],
      [30, 1],
      [10, 0],
    ];
    for (const [pct, want] of walk) {
      const before = poolOf(layers, ZERO);
      const step = stepOf(layers, pctDepth(pct), { rule: GRADUAL, steps });
      layers = step.layers;
      steps = step.steps;
      expect(steps, `at ${pct}%`).toEqual({ up: want, down: want });
      // 100%, 75%, 50%, 25%, 0% of the levels quoted on each side, to a level.
      for (const side of ['up', 'down'] as const) {
        expect(Math.abs(quoted(side) - (1 - want / 4)), `${side} at ${pct}%`).toBeLessThanOrEqual(1.5 / 49);
      }
      // A pull moves no money, and the budget holds.
      expect(poolOf(layers, ZERO)).toBe(before);
      expect(withinBudget(B, layers)).toBe(true);
    }
    // Back to the book as it was, level for level.
    expect(layers[0].up).toEqual(book.up);
    expect(layers[0].down).toEqual(book.down);
  });

  it('F-219-fade-gradual-spread: each step pulls levels spread over the side, not a block next to the price', () => {
    const step = stepOf([layerZero()], pctDepth(70), { rule: GRADUAL });
    expect(step.steps).toEqual({ up: 2, down: 2 });
    // Every other whole percent is still quoted: no gap in the asks wider than two percent.
    const ticks = step.layers[0].up.map((l) => levelTicks(l, 'up').lo);
    for (let i = 1; i < ticks.length; i += 1) expect(ticks[i] - ticks[i - 1]).toBeLessThanOrEqual(2);
    expect(step.layers[0].up.length).toBeGreaterThan(20);
  });

  it('F-219-fade-whole-side: at full depth every unfilled level of the side is pulled, the tails too', () => {
    const step = stepOf([layerZero()], pctDepth(200), { rule: GRADUAL });
    expect(step.steps).toEqual({ up: 4, down: 4 });
    expect(step.layers[0].up).toEqual([]);
    expect(step.layers[0].down).toEqual([]);
    expect(step.layers[0].shelf.up.length).toBe(book.up.length);
    expect(step.layers[0].shelf.down.length).toBe(book.down.length);
    // Nothing is posted, so nothing more can be lost; the money stays where it was.
    expect(worstLoss(step.layers)).toBe(0n);
    expect(poolOf(step.layers, ZERO)).toBe(poolOf([layerZero()], ZERO));
  });

  it('F-219-fade-keep-tails: with a band, only the levels near the price are pulled and the tails stay quoted', () => {
    const step = stepOf([layerZero()], pctDepth(200), { rule: { ...GRADUAL, bandTicks: 10 } });
    expect(step.steps).toEqual({ up: 4, down: 4 });
    const faded = step.events.flatMap((e) => e.levels);
    expect(faded.length).toBeGreaterThan(0);
    for (const level of faded) {
      expect(level.hi).toBeGreaterThan(40);
      expect(level.lo).toBeLessThan(60);
    }
    expect(step.layers[0].up.every((l) => levelTicks(l, 'up').lo >= 59)).toBe(true);
    expect(step.layers[0].down.every((l) => levelTicks(l, 'down').hi <= 41)).toBe(true);
    expect(step.layers[0].up.some((l) => levelTicks(l, 'up').lo >= 90)).toBe(true);
  });

  it('each step waits out its own hold before it is taken', () => {
    const rule = { ...GRADUAL, holdMs: 60_000 };
    const first = stepOf([layerZero()], pctDepth(130), { rule });
    expect(first.events).toEqual([]);
    expect(first.steps).toEqual({ up: 0, down: 0 });
    expect(Object.keys(first.rested).sort()).toEqual([
      'down:1',
      'down:2',
      'down:3',
      'down:4',
      'up:1',
      'up:2',
      'up:3',
      'up:4',
    ]);
    // Not yet, 30 seconds later; yes at 60, all four steps at once since the depth was there for all of them.
    const early = stepOf([layerZero()], pctDepth(130), { rule, rested: first.rested, now: 1_030_000 });
    expect(early.events).toEqual([]);
    const later = stepOf([layerZero()], pctDepth(130), { rule, rested: first.rested, now: 1_060_000 });
    expect(later.steps).toEqual({ up: 4, down: 4 });
    expect(later.events.map((e) => e.kind)).toEqual(['out']);
    expect(later.rested).toEqual({});
    // A step reached later waits from when its depth was first seen: at 70% (step 2) for a while, then 100% (step 3).
    const two = stepOf([layerZero()], pctDepth(70), { rule, now: 0 });
    const twoDone = stepOf([layerZero()], pctDepth(70), { rule, rested: two.rested, now: 60_000 });
    expect(twoDone.steps.up).toBe(2);
    const three = stepOf(twoDone.layers, pctDepth(100), {
      rule,
      steps: twoDone.steps,
      rested: twoDone.rested,
      now: 70_000,
    });
    expect(three.steps.up).toBe(2);
    expect(three.rested['up:3']).toBe(70_000);
    // The way back has no hold: the depth goes, the levels are quoted again at once.
    const gone = stepOf(three.layers, pctDepth(5), { rule, steps: three.steps, rested: three.rested, now: 70_001 });
    expect(gone.steps).toEqual({ up: 0, down: 0 });
    expect(gone.layers[0].up).toEqual(book.up);
  });

  it('F-219-fade-order: levels that would come back behind a dearer filled level retire, so the offers stay best first', () => {
    // Step 2 pulls every other ask near 50%; a buy of YES then fills the asks still quoted past them; the kill switch
    // brings the pulled ones back. Those below the last filled level would sit behind it: they retire instead.
    const half = stepOf([layerZero()], pctDepth(70), { rule: GRADUAL });
    expect(half.steps.up).toBe(2);
    const reach = half.layers[0].up.slice(0, 6).reduce((n, l) => n + l.size, 0n) - half.layers[0].up[5].size / 2n;
    const bought = quoteLayers(BUDGET, half.layers, ZERO, 0, reach);
    const traded = positionLayerZero(bought.layers, bought.q);
    for (const mode of ['off', 'auto'] as const) {
      const back = stepOf(traded, mode === 'off' ? pctDepth(70) : NO_DEPTH, { rule: GRADUAL, steps: half.steps, mode });
      expect(back.events.map((e) => e.kind)).toContain('retire');
      expect(bestFirst(back.layers)).toBe(true);
      // The first ask a taker meets is the rest of the partly filled level, not a cheaper one behind it.
      const first = offersOf(back.layers, 'up')[0];
      const last = traded[0].up[5];
      expect(first.priceNum * last.size).toBe(last.cost * first.priceDen);
      // Nothing moved money: the pool and the position are as they were, and the budget holds.
      expect(poolOf(back.layers, bought.q)).toBe(poolOf(traded, bought.q));
      expect(back.layers[0].d).toBe(traded[0].d);
      expect(withinBudget(B, back.layers)).toBe(true);
    }
  });

  it('needs real depth on both sides of the price', () => {
    const asks = depthOf(30, 44, 56);
    const oneSided: RealDepth = { bid: new Map(), ask: asks.ask };
    expect(stepOf([layerZero()], oneSided).events).toEqual([]);
  });

  it('leaves the levels alone when the depth is between the two thresholds of a step (hysteresis)', () => {
    const out = stepOf([layerZero()], pctDepth(130), { rule: GRADUAL });
    expect(out.steps.up).toBe(4);
    // 100%: below the out-threshold of step 4 coming up, above its in-threshold of 75% going down: nothing changes.
    const between = stepOf(out.layers, pctDepth(100), { rule: GRADUAL, steps: out.steps });
    expect(between.events).toEqual([]);
    expect(between.layers).toEqual(out.layers);
    expect(between.steps).toEqual(out.steps);
    // Below 75%: a quarter comes back.
    const dropped = stepOf(out.layers, pctDepth(60), { rule: GRADUAL, steps: out.steps });
    expect(dropped.events.some((e) => e.kind === 'in')).toBe(true);
    expect(dropped.steps).toEqual({ up: 3, down: 3 });
  });

  it('a filled level never fades, and a partly filled one neither', () => {
    const moved = quoteLayers(BUDGET, [layerZero()], ZERO, 0, book.up[0].size * 2n + book.up[2].size / 2n);
    const layers = positionLayerZero(moved.layers, moved.q);
    const step = stepOf(layers, depthOf(30, 44, 56));
    // The first three levels (two filled, one partly) are still posted, in order.
    expect(step.layers[0].up.slice(0, 3)).toEqual(book.up.slice(0, 3));
    expect(layerCash(step.layers[0])).toEqual(layerCash(layers[0]));
    expect(poolOf(step.layers, moved.q)).toBe(poolOf(layers, moved.q));
  });

  it('kills the fade: mode off brings everything back at the old state, whatever the depth', () => {
    const out = stepOf([layerZero()], depthOf(15, 44, 56)).layers;
    expect(out[0].up.length).toBeLessThan(book.up.length);
    const back = stepOf(out, depthOf(30, 44, 56), { mode: 'off' });
    expect(back.events.map((e) => e.kind)).toEqual(['restore']);
    expect(back.layers[0].up).toEqual(book.up);
    expect(back.layers[0].down).toEqual(book.down);
    expect(back.layers[0].shelf.up).toEqual([]);
  });

  it('a round trip through fade out and fade in is the book as it was', () => {
    const out = stepOf([layerZero()], depthOf(15, 44, 56)).layers;
    const back = stepOf(out, depthOf(1, 44, 56)).layers;
    expect(back[0].up).toEqual(book.up);
    expect(back[0].down).toEqual(book.down);
    expect(back[0].shelf).toEqual({ up: [], down: [] });
    expect(poolOf(back, ZERO)).toBe(poolOf([layerZero()], ZERO));
  });

  it('when the price has moved, the stale levels are replaced by a new layer at the price of the day, with the reserve nothing else is using', () => {
    // After a long fade only the tails are posted. The real book then sits at 80/81 and thins out.
    const gone = stepOf([shelved(layerZero(), 11, 89)], split(0.05, [77, 80], [81, 84]));
    const kinds = gone.events.map((e) => e.kind);
    expect(kinds).toEqual(['reanchor', 'retire']);
    const fresh = gone.layers[gone.layers.length - 1];
    expect(fresh.id).toBe(1);
    expect(fresh.anchorTicks).toBe(81);
    expect(fresh.d).toBe(0n);
    // Its worst loss is the reserve nothing else used, to the rounding of its levels; all together within K.
    const old = worstLoss([gone.layers[0]]);
    expect(layerReserve(fresh)).toBeLessThanOrEqual(BUDGET - old);
    expect(Number(BUDGET - old - layerReserve(fresh))).toBeLessThan(500);
    expect(withinBudget(B, gone.layers)).toBe(true);
    // The old layer's shelf is empty: what it held back is retired, the new layer is the book near the price now.
    expect(gone.layers[0].shelf).toEqual({ up: [], down: [] });
    // The pool did not move.
    expect(poolOf(gone.layers, ZERO)).toBe(poolOf([layerZero()], ZERO));
    // And the new layer quotes both sides at the price: an ask just above 81 and a bid just below.
    const ask = offersOf(gone.layers, 'up')[0];
    const bid = offersOf(gone.layers, 'down')[0];
    expect(Number(ask.priceNum) / Number(ask.priceDen)).toBeGreaterThan(0.81);
    expect(Number(ask.priceNum) / Number(ask.priceDen)).toBeLessThan(0.82);
    expect(Number(bid.priceNum) / Number(bid.priceDen)).toBeLessThan(0.81);
    expect(Number(bid.priceNum) / Number(bid.priceDen)).toBeGreaterThan(0.8);
  });

  it('returns stale levels at the old state when the price has hardly moved (the cost is under the threshold)', () => {
    // Out between 40 and 60; the real book sits at 52/53 and thins out: the levels at 50 to 52 are stale, at a cost of
    // b·KL(0.53 ‖ 0.5) = 0.4, which is far under a tenth of the free reserve.
    const out = shelved(layerZero(), 40, 60);
    const step = stepOf([out], split(0.05, [49, 52], [53, 56]));
    expect(step.events.map((e) => e.kind)).toEqual(['in']);
    expect(step.events[0].staleCostMicro).toBeGreaterThan(0);
    expect(step.layers).toHaveLength(1);
    expect(step.layers[0].up).toEqual(book.up);
    expect(step.layers[0].down).toEqual(book.down);
    expect(withinBudget(B, step.layers)).toBe(true);
  });

  it('F-219-fade-consolidate: after more re-anchors than maxLayers allows, the market maker still re-quotes, within K', () => {
    // Each round: real orders cover the book at its price (every level pulled), then thin out around a price 20 points
    // away (the pulled levels are stale, the market maker re-anchors there), then a trader buys from the new layer.
    const rule: FadeRule = { ...FADE_RULE_DEFAULTS, holdMs: 0, reanchor: true };
    const around = (centre: number, size: bigint): RealDepth => ({
      bid: new Map([[centre - 1, size]]),
      ask: new Map([[centre + 1, size]]),
    });
    let layers: Layer[] = [layerZero()];
    let q: Shares = ZERO;
    let steps = NO_STEPS;
    let reanchors = 0;
    let folded = false;
    for (let i = 0; i < 8; i += 1) {
      const here = referenceTicks({ b: B, layers, real: NO_DEPTH })!;
      const there = here + (here > 50 ? -20 : 20);
      for (const real of [around(here, 10n ** 13n), around(there, 1n)]) {
        const before = poolExact(BUDGET, layers, q);
        const step = stepFade({ b: B, layers, real, rule, mode: 'auto', now: 1_000_000 + i, rested: {}, steps });
        layers = step.layers;
        steps = step.steps;
        reanchors += step.events.filter((e) => e.kind === 'reanchor').length;
        if (layers.some((l) => l.frozen)) folded = true;
        // Never more layers than the rule allows; within K; the positions add up.
        expect(layers.length).toBeLessThanOrEqual(rule.maxLayers);
        expect(worstLoss(layers)).toBeLessThanOrEqual(BUDGET);
        expect(lossNow(layers)).toBeLessThanOrEqual(worstLoss(layers));
        expect(positionsConsistent(layers, q)).toBe(true);
        // No money moves: the pool is what it was, to the micro-unit. A consolidation folds the cash rounded up, so the
        // exact value may rise by under a micro-unit, to the pool the maker already holds (it was rounded up too).
        const rise = ratSub(poolExact(BUDGET, layers, q), before);
        expect(rise.n * rise.d >= 0n).toBe(true);
        expect(ratCeil(rise)).toBeLessThanOrEqual(1n);
        expect(ratCeil(poolExact(BUDGET, layers, q))).toBe(ratCeil(before));
      }
      // The book thinned: the market maker quotes again on both sides, around the new price.
      expect(offersOf(layers, 'up').length).toBeGreaterThan(0);
      expect(offersOf(layers, 'down').length).toBeGreaterThan(0);
      // A trader buys from it: the layers carry inventory into the next round.
      const bought = quoteLayers(BUDGET, layers, q, i % 2, 5_000_000n);
      layers = positionLayerZero(bought.layers, bought.q);
      q = bought.q;
      expect(poolMicro(BUDGET, layers, q)).toBeGreaterThanOrEqual(q.yes > q.no ? q.yes : q.no);
    }
    expect(reanchors).toBeGreaterThan(FADE_RULE_DEFAULTS.maxLayers);
    expect(folded).toBe(true);
    // The frozen inventory offers nothing: what a taker meets is the fresh layer's.
    for (const offer of [...offersOf(layers, 'up'), ...offersOf(layers, 'down')])
      expect(layers[offer.layer].frozen ?? false).toBe(false);
    // And the stored form keeps it.
    const back = decodeFade(encodeFade({ layers, rested: {}, steps, seq: 1, mode: null, rule: null }), B);
    expect(back.layers.map((l) => l.frozen ?? false)).toEqual(layers.map((l) => l.frozen ?? false));
  });

  it('with no room for a layer, or one too thin, the market maker consolidates and quotes again (never stays out)', () => {
    const real = split(0.05, [77, 80], [81, 84]);
    const full = shelved(layerZero(), 11, 89);
    const capped = stepOf([full], real, { rule: { ...RULE, maxLayers: 1 } });
    expect(capped.events.map((e) => e.kind)).toEqual(['reanchor', 'retire']);
    // Layer 0 is the frozen inventory (none here), the fresh layer quotes both sides at the price of the day.
    expect(capped.layers[0].frozen).toBe(true);
    expect(capped.layers.length).toBeLessThanOrEqual(3);
    expect(offersOf(capped.layers, 'up').length).toBeGreaterThan(0);
    expect(offersOf(capped.layers, 'down').length).toBeGreaterThan(0);
    expect(withinBudget(B, capped.layers)).toBe(true);
    expect(poolOf(capped.layers, ZERO)).toBe(poolOf([layerZero()], ZERO));
    // With almost nothing free, a normal layer would hold under 5% of b: consolidating frees the reserve of every
    // unfilled level and anchors with all of it; whatever it is, within K, and the maker's position and pool stay.
    const filled = book.up.filter((l) => levelTicks(l, 'up').hi <= 80).reduce((s, l) => s + l.size, 0n);
    const spent = quoteLayers(BUDGET, [layerZero()], ZERO, 0, filled);
    const poor = shelved(positionLayerZero(spent.layers, spent.q)[0], 81, 89);
    const thin = stepOf([poor], split(0.05, [88, 90], [91, 92]), { rule: { ...RULE, staleCostMaxPct: 0 } });
    expect(thin.layers.length).toBeLessThanOrEqual(3);
    expect(withinBudget(B, thin.layers)).toBe(true);
    expect(positionsConsistent(positionLayerZero(thin.layers, spent.q), spent.q)).toBe(true);
    expect(poolOf(thin.layers, spent.q)).toBe(poolOf([poor], spent.q));
  });

  it('the numbers 7.1 shows: the reference price, the band, b_real and b_maker, the reserve and the budget', () => {
    const n = fadeNumbers({ b: B, layers: [layerZero()], real: depthOf(1, 44, 56) }, RULE);
    expect(n.referenceTicks).toBe(50);
    expect(n.bandLowTicks).toBe(45);
    expect(n.bandHighTicks).toBe(55);
    expect(n.realB).toBeGreaterThan(0);
    expect(n.makerB).toBeLessThan(n.bStar);
    expect(n.budgetMicro).toBe(maxLossMicro(B));
    expect(n.reserveMicro).toBe(worstLoss([layerZero()]));
    expect(n.headroomMicro).toBe(BUDGET - n.reserveMicro);
    expect(n.exposureMicro).toBe(0n);
    expect(effectiveRule({ bandTicks: 9 }, null, { holdMs: 5 })).toMatchObject({
      bandTicks: 9,
      holdMs: 5,
      outPct: FADE_RULE_DEFAULTS.outPct,
    });
    expect(validRule({ bandTicks: 5, outPct: 100, inPct: 50, holdMs: 0 })).toBe(true);
    expect(validRule({ bandTicks: 5, outPct: 50, inPct: 50, holdMs: 0 })).toBe(false);
    expect(publicLevels([layerZero()]).every((l) => l.status === 'open')).toBe(true);
  });
});

describe('F-219-fade: random sequences', () => {
  type Op =
    | { kind: 'trade'; index: number; buy: boolean; at: number; mode: 'small' | 'level' | 'wide' }
    | { kind: 'real'; centre: number; width: number; mult: number }
    | { kind: 'wait'; ms: number }
    | { kind: 'mode'; off: boolean };

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant<'trade'>('trade'),
        index: fc.constantFrom(0, 1),
        buy: fc.boolean(),
        at: fc.double({ min: 0, max: 1, noNaN: true }),
        mode: fc.constantFrom<'small' | 'level' | 'wide'>('small', 'level', 'wide'),
      }),
    },
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant<'real'>('real'),
        centre: fc.integer({ min: 15, max: 85 }),
        width: fc.integer({ min: 3, max: 14 }),
        mult: fc.constantFrom(0, 0.2, 0.7, 1.2, 2.5),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ kind: fc.constant<'wait'>('wait'), ms: fc.integer({ min: 1_000, max: 200_000 }) }),
    },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant<'mode'>('mode'), off: fc.boolean() }) },
  );

  /** The real depth the maker's offers allow: no bid above its best ask and no ask below its best bid (an order that crossed would have traded). */
  function uncrossed(real: RealDepth, layers: readonly Layer[]): RealDepth {
    const ask = offersOf(layers, 'up')[0];
    const bid = offersOf(layers, 'down')[0];
    const askTick = ask ? Math.floor((100 * Number(ask.priceNum)) / Number(ask.priceDen)) : 100;
    const bidTick = bid ? Math.ceil((100 * Number(bid.priceNum)) / Number(bid.priceDen)) : 0;
    return {
      bid: new Map([...real.bid].filter(([t]) => t <= askTick)),
      ask: new Map([...real.ask].filter(([t]) => t >= bidTick)),
    };
  }

  /** The sequences of the property below, the kinds of events they reached added to `seen`. */
  const sequences = (seen: Set<string>) =>
    fc.property(fc.array(opArb, { minLength: 5, maxLength: 60 }), fc.boolean(), (ops, defaults) => {
      let layers: Layer[] = [layerZero()];
      let q: Shares = ZERO;
      let real: RealDepth = NO_DEPTH;
      let rested: Record<string, number> = {};
      let steps = NO_STEPS;
      let now = 1_000_000;
      let off = false;
      // The default rule (the whole side, stale levels back at the old state), or a band of 5 that keeps the tails and re-anchors.
      const rule: FadeRule = defaults ? { ...FADE_RULE_DEFAULTS, holdMs: 30_000 } : { ...RULE, holdMs: 30_000 };
      for (const op of ops) {
        if (op.kind === 'trade') {
          const held = op.index === 0 ? q.yes : q.no;
          const level = book.up[0].size;
          const wanted =
            op.mode === 'small'
              ? 1n + BigInt(Math.floor(op.at * 5_000))
              : op.mode === 'level'
                ? 1n + BigInt(Math.floor(op.at * Number(level)))
                : 1n + BigInt(Math.floor(op.at * 60_000_000));
          const shares = op.buy ? wanted : -(wanted < held ? wanted : held);
          if (shares === 0n) continue;
          try {
            const quoted = quoteLayers(BUDGET, layers, q, op.index, shares);
            layers = positionLayerZero(quoted.layers, quoted.q);
            q = quoted.q;
          } catch (err) {
            if (!(err instanceof BeyondBookError)) throw err;
          }
        } else if (op.kind === 'real') {
          real = depthOf(op.mult * 10, op.centre - op.width, op.centre + op.width);
        } else if (op.kind === 'wait') {
          now += op.ms;
        } else {
          off = op.off;
        }
        const before = poolOf(layers, q);
        const step = stepFade({
          b: B,
          layers,
          real: uncrossed(real, layers),
          rule,
          mode: off ? 'off' : 'auto',
          now,
          rested,
          steps,
        });
        layers = step.layers;
        rested = step.rested;
        steps = step.steps;
        for (const e of step.events) seen.add(e.kind);
        if ((step.steps.up > 0 && step.steps.up < 4) || (step.steps.down > 0 && step.steps.down < 4))
          seen.add('partial');
        // The fade moves no money: the pool is what it was.
        expect(poolOf(layers, q)).toBe(before);
        expect(positionsConsistent(layers, q)).toBe(true);
        // The budget: exposure plus posted reserve is at most K.
        expect(worstLoss(layers)).toBeLessThanOrEqual(BUDGET);
        expect(lossNow(layers)).toBeLessThanOrEqual(worstLoss(layers));
        // The pool covers what the winners are owed, and the maker never goes below 0 on either outcome.
        const owed = q.yes > q.no ? q.yes : q.no;
        expect(poolOf(layers, q)).toBeGreaterThanOrEqual(owed);
        // Every level the layers hold is a level the book built, or a level of a layer: no level is made up or counted twice.
        const keys = new Set<string>();
        for (const layer of layers) {
          for (const side of ['up', 'down'] as const) {
            for (const lv of [...layer[side], ...layer.shelf[side]]) {
              const key = levelKey(layer.id, side, lv);
              expect(keys.has(key)).toBe(false);
              keys.add(key);
            }
          }
        }
        // Until a re-anchor, the first layer holds no level the book did not build (a level that could only come back
        // out of order retires), and what a taker meets is best first, both ways (#219 review).
        if (layers.length === 1) {
          const posted = layers[0].up.length + layers[0].shelf.up.length;
          expect(posted).toBeLessThanOrEqual(book.up.length);
        }
        expect(bestFirst(layers)).toBe(true);
      }
    });

  it('the worst loss of everything held and posted stays within K, the pool covers the claim, the positions add up, over every sequence', () => {
    const seen = new Set<string>();
    fc.assert(sequences(seen), { numRuns: NUM_RUNS });
    // The sequences reach the gradual rule: a pull, a re-quote, and a side part pulled (#219). Re-anchors are rarer and
    // have their own tests above.
    for (const kind of ['out', 'in', 'partial']) expect(seen.has(kind), kind).toBe(true);
  });

  it('F-219-fade-pool-seed: the sequence that once moved the pool by a micro-unit in a consolidation keeps it (seed 654290037)', () => {
    // A consolidation rounded the folded cash down, so the state's value fell by under a micro-unit and the pool, rounded
    // up, by one. It now rounds it up (`residualLayers`): the pool stays what it was, to the micro-unit.
    fc.assert(sequences(new Set()), {
      seed: 654290037,
      path: '58:1:7:5:2:2:8:7:3:2:8:4:4:11:12:10:10:10:10:11:10:10:12:15:15:16:15:14:14:14:14:14:14:14:14:14:14',
      endOnFailure: true,
    });
  });

  it('a round trip across fades never profits the trader, and fading and returning never moves the pool', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 40 }),
        fc.double({ min: 0.2, max: 4, noNaN: true }),
        fc.constantFrom(0, 1),
        (tens, mult, index) => {
          const size = BigInt(tens) * 1_000_000n;
          const start: Layer[] = [layerZero()];
          const bought = quoteLayers(BUDGET, start, ZERO, index, size);
          let layers = positionLayerZero(bought.layers, bought.q);
          // The depth arrives, the maker's unfilled levels near the price fade; then it goes, they come back.
          const faded = stepFade({
            b: B,
            layers,
            real: uncrossed(depthOf(mult * 10, 30, 70), layers),
            rule: RULE,
            mode: 'auto',
            now: 5,
            rested: NO_REST,
          });
          layers = faded.layers;
          const poolBetween = poolOf(layers, bought.q);
          expect(poolBetween).toBe(poolOf(positionLayerZero(bought.layers, bought.q), bought.q));
          const back = stepFade({
            b: B,
            layers,
            real: NO_DEPTH,
            rule: RULE,
            mode: 'auto',
            now: 10,
            rested: faded.rested,
            steps: faded.steps,
          });
          layers = back.layers;
          expect(poolOf(layers, bought.q)).toBe(poolBetween);
          const sold = quoteLayers(BUDGET, layers, bought.q, index, -size);
          // Cost and proceeds: the trader paid at least what it got back.
          expect(bought.costMicro + sold.costMicro).toBeGreaterThanOrEqual(0n);
          // And the maker's pool is where it began, plus the rounding.
          const end = poolOf(positionLayerZero(sold.layers, sold.q), sold.q);
          expect(end).toBeGreaterThanOrEqual(BUDGET);
          expect(end - BUDGET).toBeLessThanOrEqual(4n);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('F-219-fade: the stored form', () => {
  it('reads the first form as one layer and writes the second so that it reads back as it was', () => {
    const first = decodeFade(
      JSON.stringify({
        v: 1,
        up: book.up.map((l) => [l.size.toString(), l.cost.toString()]),
        down: book.down.map((l) => [l.size.toString(), l.cost.toString()]),
      }),
      B,
    );
    expect(first.layers).toHaveLength(1);
    expect(first.layers[0].up).toEqual(book.up);
    expect(first.seq).toBe(0);
    const gone = stepOf([shelved(first.layers[0], 11, 89)], split(0.05, [77, 80], [81, 84]));
    expect(gone.layers.length).toBeGreaterThan(1);
    const state = {
      layers: gone.layers,
      rested: { 'up:3': 123 },
      steps: { up: 2, down: 4 },
      seq: 4,
      mode: 'auto' as const,
      rule: { bandTicks: 7 },
    };
    const text = encodeFade(state);
    const back = decodeFade(text, B);
    expect(back.layers.length).toBe(state.layers.length);
    back.layers.forEach((layer, i) => {
      expect(layer.up).toEqual(state.layers[i].up);
      expect(layer.down).toEqual(state.layers[i].down);
      expect(layer.shelf).toEqual(state.layers[i].shelf);
      expect(layer.id).toBe(state.layers[i].id);
      expect(layer.b).toBe(i === 0 ? B : state.layers[i].b);
      if (i > 0) expect(layer.d).toBe(state.layers[i].d);
    });
    expect(back.rested).toEqual(state.rested);
    expect(back.steps).toEqual({ up: 2, down: 4 });
    expect(back.mode).toBe('auto');
    expect(back.rule).toEqual({ bandTicks: 7 });
    expect(encodeFade(back)).toBe(text);
  });

  it('refuses anything that is not what it writes', () => {
    for (const text of [
      '',
      'nope',
      '{"v":3}',
      '{"v":2,"layers":[],"seq":0}',
      '{"v":2,"seq":-1,"layers":[{"id":0,"anchor":50,"up":[],"down":[]}]}',
      '{"v":2,"seq":0,"steps":{"up":5},"layers":[{"id":0,"anchor":50,"up":[],"down":[]}]}',
      '{"v":2,"seq":0,"mode":"maybe","layers":[{"id":0,"anchor":50,"up":[],"down":[]}]}',
    ]) {
      expect(() => decodeFade(text, B)).toThrow(RangeError);
    }
  });

  it('has the defaults of the simulation (scripts/book-fade-sim.ts): the whole side, depth within 10, hysteresis 0.25 (out at 125% and in at 75%), 12 hours, re-entry at the anchor', () => {
    expect(FADE_RULE_DEFAULTS).toMatchObject({
      bandTicks: 99,
      depthTicks: 10,
      outPct: 125,
      inPct: 75,
      holdMs: 12 * 3_600_000,
      staleCostMaxPct: 0,
    });
    expect(validRule(FADE_RULE_DEFAULTS)).toBe(true);
  });

  it('keeps the time of the last change, for the public `since`', () => {
    const gone = stepOf([shelved(layerZero(), 11, 89)], split(0.05, [77, 80], [81, 84]));
    const state = { layers: gone.layers, rested: {}, seq: 1, mode: null, rule: null, at: 1_800_000_000_000 };
    expect(decodeFade(encodeFade(state), B).at).toBe(1_800_000_000_000);
  });

  it('is small: the stored state of a market with a re-anchored layer is a few kilobytes', () => {
    const gone = stepOf([shelved(layerZero(), 11, 89)], split(0.05, [77, 80], [81, 84]));
    const text = encodeFade({ layers: gone.layers, rested: {}, seq: 3, mode: null, rule: null });
    expect(text.length).toBeLessThan(16_000);
  });
});
