import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { logit, sigmoid } from '@/lib/forecast';
import {
  afterPlacing,
  beliefOf,
  CENT_MICRO,
  legsOf,
  orderShares,
  placementOrder,
  positionPrice,
  stageForBelief,
  stageForTarget,
  stagedPrice,
  stageProblem,
  stageTotals,
  type Stage,
} from '@/lib/staging';

const B = 700_000_000; // b = 700 \$ in micro-units
const SHARE = 1_000_000; // one share in micro-shares

describe('#78: the trading widget starts from your position and sells the other side first', () => {
  it('without a position, the belief starts at the market and a drag stages what it did before', () => {
    expect(positionPrice(0.3, B, 0, 0)).toBeCloseTo(0.3, 12);
    fc.assert(
      fc.property(
        fc.double({ min: 0.02, max: 0.98, noNaN: true }),
        fc.double({ min: 0.02, max: 0.98, noNaN: true }),
        (p, q) => {
          expect(stageForTarget(p, B, 0, 0, q)).toEqual(stageForBelief(p, q, B));
        },
      ),
    );
  });

  it('with a position, the belief starts where holding it would put the price, and staying there stages nothing', () => {
    // 100 YES held at 30 %: the dot is above the market, as if those shares were bought now.
    const start = positionPrice(0.3, B, 100 * SHARE, 0);
    expect(start).toBeCloseTo(sigmoid(logit(0.3) + (100 * SHARE) / B), 12);
    expect(start).toBeGreaterThan(0.3);
    expect(positionPrice(0.3, B, 0, 100 * SHARE)).toBeLessThan(0.3);
    // Both sides held: only the difference counts.
    expect(positionPrice(0.3, B, 150 * SHARE, 50 * SHARE)).toBeCloseTo(start, 12);
    expect(stageForTarget(0.3, B, 100 * SHARE, 0, start)).toBeNull();
    expect(beliefOf(0.3, B, 100 * SHARE, 0, null)).toBeCloseTo(start, 12);
  });

  it('moving up while holding NO sells the NO first, then buys YES with the rest; moving down mirrors it', () => {
    const held = 50 * SHARE;
    const up = stageForTarget(0.4, B, 0, held, 0.7)!;
    expect(up.before).toEqual({ side: 'no', amountMicro: expect.any(Number) });
    expect(up.before!.amountMicro).toBeLessThan(0);
    expect(up).toMatchObject({ side: 'yes' });
    expect(up.amountMicro).toBeGreaterThan(0);
    expect(legsOf(up).map((l) => l.side)).toEqual(['no', 'yes']);
    // The sale sells no more than is held.
    expect(-Number(orderShares(0.4, B, up.before!))).toBeLessThanOrEqual(held);

    const down = stageForTarget(0.6, B, held, 0, 0.3)!;
    expect(legsOf(down).map((l) => [l.side, Math.sign(l.amountMicro)])).toEqual([
      ['yes', -1],
      ['no', 1],
    ]);
  });

  it('a move the held shares cover is a sale only', () => {
    const held = 500 * SHARE;
    const start = positionPrice(0.5, B, 0, held);
    const s = stageForTarget(0.5, B, 0, held, start + 0.05)!;
    expect(s.before).toBeUndefined();
    expect(s.side).toBe('no');
    expect(s.amountMicro).toBeLessThan(0);
  });

  it('every stage lands the dot on the target, its legs in whole cents, never selling more than is held', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.05, max: 0.95, noNaN: true }),
        fc.integer({ min: 0, max: 800 }),
        fc.integer({ min: 0, max: 800 }),
        fc.double({ min: 0.05, max: 0.95, noNaN: true }),
        (p, yes, no, q) => {
          const heldYes = yes * SHARE;
          const heldNo = no * SHARE;
          const s = stageForTarget(p, B, heldYes, heldNo, q);
          if (!s) {
            expect(Math.abs(q - positionPrice(p, B, heldYes, heldNo))).toBeLessThan(0.01);
            return;
          }
          let price = p;
          for (const leg of legsOf(s)) {
            expect(Math.abs(leg.amountMicro % CENT_MICRO)).toBe(0);
            expect(leg.amountMicro).not.toBe(0);
            if (leg.amountMicro < 0) {
              const sold = -Number(orderShares(price, B, leg) ?? 0n);
              expect(sold).toBeLessThanOrEqual(leg.side === 'yes' ? heldYes : heldNo);
            }
            price = stagedPrice(price, B, leg)!;
          }
          expect(stagedPrice(p, B, s)).toBeCloseTo(price, 9);
          expect(stageProblem(p, B, s)).toBeNull();
          // Cents of rounding move the dot by far less than a point.
          expect(Math.abs(beliefOf(p, B, heldYes, heldNo, s) - q)).toBeLessThan(5e-3);
        },
      ),
    );
  });

  it('places every sale before any buy, and a market’s sale before its buy', () => {
    const stages: Stage[] = [
      { marketId: 'a', side: 'yes', amountMicro: 10 * CENT_MICRO },
      {
        marketId: 'b',
        side: 'yes',
        amountMicro: 20 * CENT_MICRO,
        before: { side: 'no', amountMicro: -5 * CENT_MICRO },
      },
      { marketId: 'c', side: 'no', amountMicro: -7 * CENT_MICRO },
    ];
    expect(placementOrder(stages).map((l) => `${l.marketId}:${l.role}`)).toEqual([
      'b:before',
      'c:main',
      'a:main',
      'b:main',
    ]);
    expect(stageTotals(stages)).toEqual({ buysMicro: 30 * CENT_MICRO, salesMicro: 12 * CENT_MICRO });
  });

  it('drops the legs that filled, so a retry never sells again what was sold', () => {
    const two: Stage = {
      marketId: 'b',
      side: 'yes',
      amountMicro: 20 * CENT_MICRO,
      before: { side: 'no', amountMicro: -5 * CENT_MICRO },
    };
    const other: Stage = { marketId: 'a', side: 'yes', amountMicro: 10 * CENT_MICRO };
    // The sale filled and the buy got no answer: the stage keeps only the buy.
    expect(afterPlacing([two, other], [{ marketId: 'b', role: 'before' }])).toEqual([
      { marketId: 'b', side: 'yes', amountMicro: 20 * CENT_MICRO },
      other,
    ]);
    expect(
      afterPlacing(
        [two, other],
        [
          { marketId: 'b', role: 'before' },
          { marketId: 'b', role: 'main' },
          { marketId: 'a', role: 'main' },
        ],
      ),
    ).toEqual([]);
    expect(afterPlacing([two], [])).toEqual([two]);
  });
});
