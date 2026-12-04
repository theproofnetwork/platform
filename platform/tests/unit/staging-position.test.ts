import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { lmsrCurve, logit, sigmoid } from '@/lib/lmsr-curve';
import {
  afterPlacing,
  beliefOf,
  CENT_MICRO,
  legsOf,
  orderShares,
  placementOrder,
  stageForBelief,
  stageForTarget,
  stagedPrice,
  stageProblem,
  stageTotals,
  type Stage,
} from '@/lib/staging';

const B = 700_000_000; // b = 700 $ in micro-units
const CURVE = lmsrCurve(B);
const SHARE = 1_000_000; // one share in micro-shares

describe('#78: the trading widget trades from the market price and sells the other side first', () => {
  it('without a position, the belief starts at the market and a drag stages what it did before', () => {
    expect(beliefOf(0.3, CURVE, null)).toBe(0.3);
    fc.assert(
      fc.property(
        fc.double({ min: 0.02, max: 0.98, noNaN: true }),
        fc.double({ min: 0.02, max: 0.98, noNaN: true }),
        (p, q) => {
          expect(stageForTarget(p, CURVE, 0, 0, q)).toEqual(stageForBelief(p, q, CURVE));
        },
      ),
    );
  });

  it('with a position, the belief still starts at the market: staying there stages nothing, and holding YES a drag up only buys', () => {
    expect(stageForTarget(0.3, CURVE, 100 * SHARE, 0, 0.3)).toBeNull();
    expect(stageForTarget(0.3, CURVE, 0, 100 * SHARE, 0.3)).toBeNull();
    // Nothing to sell on the way up while holding YES: the same bet as without a position.
    expect(stageForTarget(0.3, CURVE, 100 * SHARE, 0, 0.5)).toEqual(stageForBelief(0.3, 0.5, CURVE));
  });

  it('moving up while holding NO sells the NO first, then buys YES with the rest; moving down mirrors it', () => {
    const held = 50 * SHARE;
    const up = stageForTarget(0.4, CURVE, 0, held, 0.7)!;
    expect(up.before).toEqual({ side: 'no', amountMicro: expect.any(Number), sharesMicro: -held });
    expect(up.before!.amountMicro).toBeLessThan(0);
    expect(up).toMatchObject({ side: 'yes' });
    expect(up.amountMicro).toBeGreaterThan(0);
    expect(legsOf(up).map((l) => l.side)).toEqual(['no', 'yes']);
    // The sale sells no more than is held.
    expect(-Number(orderShares(0.4, CURVE, up.before!))).toBeLessThanOrEqual(held);

    const down = stageForTarget(0.6, CURVE, held, 0, 0.3)!;
    expect(legsOf(down).map((l) => [l.side, Math.sign(l.amountMicro)])).toEqual([
      ['yes', -1],
      ['no', 1],
    ]);
  });

  it('a move the held shares cover is a sale only', () => {
    const held = 500 * SHARE;
    const s = stageForTarget(0.5, CURVE, 0, held, 0.55)!;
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
          const s = stageForTarget(p, CURVE, heldYes, heldNo, q);
          if (!s) {
            expect(Math.abs(q - p)).toBeLessThan(0.01);
            return;
          }
          let price = p;
          for (const leg of legsOf(s)) {
            expect(Math.abs(leg.amountMicro % CENT_MICRO)).toBe(0);
            expect(leg.amountMicro).not.toBe(0);
            if (leg.amountMicro < 0) {
              const sold = -Number(orderShares(price, CURVE, leg) ?? 0n);
              expect(sold).toBeLessThanOrEqual(leg.side === 'yes' ? heldYes : heldNo);
            }
            price = stagedPrice(price, CURVE, leg)!;
          }
          expect(stagedPrice(p, CURVE, s)).toBeCloseTo(price, 9);
          expect(stageProblem(p, CURVE, s)).toBeNull();
          // Cents of rounding move the dot by far less than a point.
          expect(Math.abs(beliefOf(p, CURVE, s) - q)).toBeLessThan(5e-3);
        },
      ),
    );
  });

  it('a staged sale fixes its shares: all held is exactly held, whatever the price does by Bet (#78 review)', () => {
    const held = 80 * SHARE;
    // Holding NO, dragging far up: sell all the NO, then buy YES.
    const s = stageForTarget(0.4, CURVE, 0, held, 0.8)!;
    expect(s.before).toMatchObject({ side: 'no', sharesMicro: -held });
    // The price moved after staging, by someone else's trade: still exactly the shares held, not a money
    // amount turned into shares at the new price.
    for (const later of [0.35, 0.4, 0.45]) expect(orderShares(later, CURVE, s.before!)).toBe(BigInt(-held));
    // The YES price after the sale follows from those shares.
    expect(stagedPrice(0.4, CURVE, s.before!)).toBeCloseTo(sigmoid(logit(0.4) + held / B), 9);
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
