import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { forecast } from '@/lib/forecast';
import { lmsrCurve } from '@/lib/lmsr-curve';
import { curveOf, makerUi, weightOf } from '@/lib/maker-ui';
import { referencePrice, shownYes } from '@/lib/reference-price';
import { UNPRICED } from '@/lib/price-curve';
import {
  beliefOf,
  CENT_MICRO,
  legsOf,
  legStart,
  orderBound,
  orderShares,
  parseAmount,
  placementOrder,
  stagedPrice,
  stageForTarget,
  stageProblem,
  type Stage,
} from '@/lib/staging';
import { getMaker, type MakerState } from '@/server/makers';

/**
 * Issue #219: the Prediction tab's timeline (one problem's markets by due date, the estimate, trades staged by
 * dragging, `lib/staging.ts`) predates the book. These hold it for problems whose markets are books, LMSRs, or both:
 *
 * - the book has a curve the widget can stage with: the LMSR's price at the position, the book's own integer cost, so
 *   an order placed from a stage is never refused for costing more than the amount shown (`orderBound`);
 * - the timeline and the estimate read the reference price and the depth weights in the same way for both makers;
 * - a market that moves from the LMSR to the book keeps its place in the estimate (same price, same weight).
 */

const UNIT = 1_000_000n;
const book = getMaker('book');
const lmsr = getMaker('lmsr');

/** A market of each kind with this collateral and these shares: the server's state and what a page reads of it. */
function market(type: 'book' | 'lmsr', collateralMicro: bigint, shares: [bigint, bigint]) {
  const maker = type === 'book' ? book : lmsr;
  const { b, params } = maker.open(collateralMicro);
  const state: MakerState = maker.stateOf(b, shares, params);
  return { maker, state, page: { maker: type, b }, p: maker.yesPrice(state) };
}

/** What the server charges for every leg of a stage, in the order Bet places them, from the state it starts in. */
function placeAll(m: ReturnType<typeof market>, stage: Omit<Stage, 'marketId'>) {
  const curve = curveOf(m.page);
  let state = m.state;
  const out: { costMicro: bigint; bound: bigint }[] = [];
  for (const leg of legsOf(stage)) {
    // Each leg is sized from the price before it, as the widget sizes it when Bet is pressed.
    const shares = orderShares(m.maker.yesPrice(state), curve, leg);
    expect(shares, 'a staged leg is an order').not.toBeNull();
    const index = leg.side === 'yes' ? 0 : 1;
    const { costMicro } = m.maker.quote(state, index, shares!);
    out.push({ costMicro, bound: orderBound(leg) });
    state = m.maker.apply(state, index, shares!);
  }
  return { legs: out, after: m.maker.yesPrice(state) };
}

const collateralArb = fc.constantFrom(20n * UNIT, 1_000n * UNIT, 250_000n * UNIT);
const sharesArb = fc.tuple(
  fc.integer({ min: 0, max: 60_000_000 }).map(BigInt),
  fc.integer({ min: 0, max: 60_000_000 }).map(BigInt),
);

describe('F-219-timeline-curve: trades are staged on a book market and cost what the book charges', () => {
  it('the book has a curve the widget can use, and a re-anchored book (several layers) has none', () => {
    const { b } = book.open(1_000n * UNIT);
    expect(makerUi('book').curve(b)).not.toBe(UNPRICED);
    expect(makerUi('book').curve(b)).toBe(makerUi('book').curve(b));
    expect(curveOf({ maker: 'book', b, makerState: { state: 'whole' } })).not.toBe(UNPRICED);
    expect(curveOf({ maker: 'book', b, makerState: { state: 'layered' } })).toBe(UNPRICED);
  });

  it('its price is the one the book shows: the LMSR’s at the position', () => {
    fc.assert(
      fc.property(collateralArb, sharesArb, fc.integer({ min: -50_000_000, max: 50_000_000 }), (k, shares, n) => {
        const m = market('book', k, shares);
        const after = curveOf(m.page).priceAfterShares(m.p, n);
        expect(after).not.toBeNull();
        const theirs = m.maker.yesPrice(m.maker.apply(m.state, 0, BigInt(n)));
        expect(Math.abs(after! - theirs)).toBeLessThan(1e-9);
      }),
      { numRuns: 150 },
    );
  });

  it('dragging to a belief stages an order the server fills within its bound, and that lands on the belief', () => {
    fc.assert(
      fc.property(
        collateralArb,
        sharesArb,
        fc.double({ min: 0.02, max: 0.98, noNaN: true }),
        fc.constantFrom(0, 3_000_000, 90_000_000),
        fc.constantFrom('yes', 'no'),
        (k, shares, q, held, heldSide) => {
          const m = market('book', k, shares);
          const curve = curveOf(m.page);
          const stage = stageForTarget(m.p, curve, heldSide === 'yes' ? held : 0, heldSide === 'no' ? held : 0, q);
          if (stage === null) {
            expect(Math.abs(q - m.p)).toBeLessThan(0.02);
            return;
          }
          expect(stageProblem(m.p, curve, stage)).toBeNull();
          const placed = placeAll(m, stage);
          // A buy costs at most its amount and a cent; a sale pays at least its amount less a cent (`orderBound`).
          for (const leg of placed.legs) expect(leg.costMicro <= leg.bound).toBe(true);
          expect(Math.abs(placed.after - q)).toBeLessThan(6e-3);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('a typed amount buys, or sells, at most what it says, at the book’s price', () => {
    fc.assert(
      fc.property(
        collateralArb,
        sharesArb,
        fc.integer({ min: 1, max: 40_000 }),
        fc.constantFrom('yes', 'no'),
        (k, shares, cents, side) => {
          const m = market('book', k, shares);
          const curve = curveOf(m.page);
          for (const amountMicro of [cents * CENT_MICRO, -Math.min(cents * CENT_MICRO, 5_000_000)]) {
            const stage = { side, amountMicro } as const;
            if (stageProblem(m.p, curve, stage) !== null) continue;
            const [leg] = placeAll(m, stage).legs;
            expect(leg.costMicro <= leg.bound).toBe(true);
            // And not far below it: a cent of rounding, plus one share's price.
            expect(leg.costMicro >= orderBound(stage) - 2n * BigInt(CENT_MICRO) - 1_000_000n).toBe(true);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('the LMSR’s own cost would be refused on a deep book: the chord costs more than the curve, by more than a cent', () => {
    const m = market('book', 250_000n * UNIT, [0n, 0n]);
    const naive = lmsrCurve(m.page.b);
    let refused = 0;
    for (let q = 0.52; q < 0.98; q += 0.0137) {
      const bet = naive.betToPrice(m.p, q)!;
      const amount = Math.round(bet.cost / CENT_MICRO) * CENT_MICRO;
      const { costMicro } = m.maker.quote(m.state, 0, BigInt(Math.floor(bet.shares)));
      if (costMicro > orderBound({ amountMicro: amount })) refused += 1;
    }
    expect(refused).toBeGreaterThan(0);
  });

  it('the book ends at 99% and 1%: a belief past it trades to the end, a spend past it has no price', () => {
    const m = market('book', 100n * UNIT, [0n, 0n]);
    const curve = curveOf(m.page);
    const up = curve.betToPrice(m.p, 0.9999)!;
    expect(up.side).toBe('yes');
    const end = m.maker.limit!(m.state, 0, 'buy');
    expect(Math.abs(up.shares - Number(end.sharesMicro))).toBeLessThan(2);
    expect(curve.priceAfterShares(m.p, Number(end.sharesMicro) + 10)).toBeNull();
    expect(curve.priceAfterSpend(m.p, 'yes', 1_000_000_000)).toBeNull();
    expect(stageProblem(m.p, curve, { side: 'yes', amountMicro: 1_000_000_000 })).toMatch(/too large/);
    const stage = stageForTarget(m.p, curve, 0, 0, 0.9999)!;
    expect(stage.side).toBe('yes');
    for (const leg of placeAll(m, stage).legs) expect(leg.costMicro <= leg.bound).toBe(true);
  });

  it('a problem with a book and an LMSR market stages both, sales first, each costing close to the other', () => {
    const shares: [bigint, bigint] = [40_000_000n, 10_000_000n];
    const a = market('lmsr', 1_000n * UNIT, shares);
    const b = market('book', 1_000n * UNIT, shares);
    expect(Math.abs(a.p - b.p)).toBeLessThan(1e-12);
    const sa = stageForTarget(a.p, curveOf(a.page), 0, 0, 0.8)!;
    const sb = stageForTarget(b.p, curveOf(b.page), 25_000_000, 0, 0.3)!;
    const stages: Stage[] = [
      { marketId: 'lmsr', ...sa },
      { marketId: 'book', ...sb },
    ];
    // Holding YES, the book's stage sells it first, and Bet places that sale before every buy.
    expect(sb.before?.side).toBe('yes');
    expect(placementOrder(stages).map((l) => `${l.marketId}:${l.role}`)).toEqual([
      'book:before',
      'lmsr:main',
      'book:main',
    ]);
    for (const leg of placeAll(a, sa).legs) expect(leg.costMicro <= leg.bound).toBe(true);
    for (const leg of placeAll(b, sb).legs) expect(leg.costMicro <= leg.bound).toBe(true);
    // The same move costs the book a hair more than the LMSR (the chord lies above the curve), never less.
    const same = stageForTarget(b.p, curveOf(b.page), 0, 0, 0.8)!;
    expect(same.amountMicro).toBeGreaterThanOrEqual(sa.amountMicro);
    expect(same.amountMicro - sa.amountMicro).toBeLessThanOrEqual(2 * CENT_MICRO);
    // A typed amount reads the same on both.
    const typed = { side: 'yes' as const, amountMicro: parseAmount('+25')! };
    expect(
      Math.abs(stagedPrice(a.p, curveOf(a.page), typed)! - stagedPrice(b.p, curveOf(b.page), typed)!),
    ).toBeLessThan(1e-4);
    expect(legStart(b.p, curveOf(b.page), sb)).not.toBeNull();
  });
});

describe('F-219-timeline-reference: the timeline and the estimate read book and LMSR markets alike', () => {
  const DAY = 86_400_000;

  it('without a stage the widget’s belief is the price the timeline shows; a stage trades from the maker’s price', () => {
    const m = market('book', 1_000n * UNIT, [30_000_000n, 0n]);
    const curve = curveOf(m.page);
    const shown = m.p + 0.0004;
    expect(beliefOf(m.p, curve, null, shown)).toBe(shown);
    expect(beliefOf(m.p, curve, null)).toBe(m.p);
    const stage = stageForTarget(m.p, curve, 0, 0, 0.7)!;
    expect(beliefOf(m.p, curve, stage, shown)).toBe(stagedPrice(m.p, curve, stage));
  });

  it('a book and an LMSR market with the same shares, depth and snapshot weigh and price the same in the estimate', () => {
    fc.assert(
      fc.property(
        collateralArb,
        sharesArb,
        fc.double({ min: 0, max: 5, noNaN: true }),
        fc.boolean(),
        (k, shares, realShare, snapshot) => {
          const a = market('lmsr', k, shares);
          const b = market('book', k, shares);
          const depth = { makerDepth: a.page.b, realDepth: realShare * a.page.b };
          const ref = snapshot ? { price: a.p, bid: null, ask: null, ...depth } : null;
          expect(weightOf(a.page, ref)).toBe(weightOf(b.page, ref));
          expect(shownYes(a.p, ref)).toBe(shownYes(b.p, ref));
        },
      ),
      { numRuns: 100 },
    );
  });

  it('a mixed problem’s estimate weighs resting depth on the book and reads its reference price', () => {
    const now = 0;
    const a = market('lmsr', 1_000n * UNIT, [0n, 0n]);
    const b = market('book', 1_000n * UNIT, [0n, 60_000_000n]);
    const quote = book.standing!(b.state);
    // Real orders either side of the book market's price: depth that the estimate weighs it by, with its maker's.
    const ref = referencePrice({
      maker: { price: b.p, ...quote },
      real: [
        { price: 0.48, bid: 400_000_000, ask: 0 },
        { price: 0.5, bid: 0, ask: 400_000_000 },
      ],
    });
    expect(ref.realDepth).toBeGreaterThan(0);
    const points = [
      { at: 30 * DAY, price: shownYes(a.p, null), weight: weightOf(a.page, null) },
      {
        at: 90 * DAY,
        price: shownYes(b.p, ref),
        weight: weightOf(b.page, { makerDepth: ref.makerDepth, realDepth: ref.realDepth }),
      },
    ];
    const f = forecast(points, now)!;
    // The later market's price is below the earlier one's: pooled, by weights in which the book's resting depth counts.
    expect(f.monotone).toBe(false);
    const wa = points[0].weight;
    const wb = points[1].weight;
    expect(wb).toBeGreaterThan(wa);
    expect(f.curve[0].price).toBeCloseTo((points[0].price * wa + points[1].price * wb) / (wa + wb), 12);
  });
});

describe('F-219-timeline-migrate: a market moved from the LMSR to the book keeps its place in the estimate', () => {
  it('same shares and size: the same price shown, the same weight, so the same estimate; staging stays close', () => {
    fc.assert(
      fc.property(collateralArb, sharesArb, (k, shares) => {
        const before = market('lmsr', k, shares);
        // The move keeps `b`, the shares and the collateral (AGENTS.md invariants 3, 4): the book is built from them.
        const after = { ...before, maker: book, page: { maker: 'book', b: before.page.b } as const };
        after.state = book.stateOf(before.page.b, shares, null);
        after.p = book.yesPrice(after.state);
        expect(Math.abs(after.p - before.p)).toBeLessThan(1e-12);
        // The snapshot the LMSR left (no real depth, its `b`) and the book's own after the move say the same.
        const lmsrRef = referencePrice({ maker: { price: before.p, bid: null, ask: null, depth: before.page.b } });
        const bookRef = referencePrice({ maker: { price: after.p, ...book.standing!(after.state) } });
        expect(Math.abs(bookRef.price - lmsrRef.price)).toBeLessThan(1e-12);
        expect(weightOf(after.page, bookRef)).toBe(weightOf(before.page, lmsrRef));
        const at = 40 * 86_400_000;
        const other = { at: 10 * 86_400_000, price: 0.3, weight: before.page.b / 2 };
        const fBefore = forecast([other, { at, price: lmsrRef.price, weight: weightOf(before.page, lmsrRef) }], 0)!;
        const fAfter = forecast([other, { at, price: bookRef.price, weight: weightOf(after.page, bookRef) }], 0)!;
        expect(Math.abs(fAfter.expected! - fBefore.expected!)).toBeLessThan(1);
      }),
      { numRuns: 100 },
    );
  });
});
