import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { costToTrade } from '@/lib/lmsr';
import { logit } from '@/lib/forecast';
import {
  orderBound,
  orderShares,
  parseAmount,
  placeable,
  stageForBelief,
  stagedPrice,
  stagedShares,
  stageProblem,
  stageTotals,
} from '@/lib/staging';

const B = 700_000_000; // b = 700 \$ in micro-units

describe('I77-AC6: the trading widget stages bets that move each market to the belief', () => {
  it('dragging a market to a belief stages the bet whose price after is that belief, to the cent', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.02, max: 0.98, noNaN: true }),
        fc.double({ min: 0.02, max: 0.98, noNaN: true }),
        (p, q) => {
          const s = stageForBelief(p, q, B);
          if (!s) {
            expect(Math.abs(q - p)).toBeLessThan(0.01);
            return;
          }
          expect(s.amountMicro).toBeGreaterThan(0);
          expect(s.side).toBe(q > p ? 'yes' : 'no');
          // A cent's rounding moves the price by far less than a tenth of a point.
          expect(Math.abs(stagedPrice(p, B, s)! - q)).toBeLessThan(1e-3);
        },
      ),
    );
  });

  it('a staged spend buys the shares the LMSR prices at that spend; a sale sells shares for its proceeds', () => {
    const p = 0.31;
    const board = [B * logit(p), 0];
    const buy = { side: 'yes' as const, amountMicro: 300_000_000 };
    const shares = stagedShares(p, B, buy)!;
    expect(costToTrade(board, 0, shares, B)).toBeCloseTo(300_000_000, 0);
    const sell = { side: 'yes' as const, amountMicro: -100_000_000 };
    const sold = stagedShares(p, B, sell)!;
    expect(sold).toBeLessThan(0);
    expect(costToTrade(board, 0, sold, B)).toBeCloseTo(-100_000_000, 0);
    expect(orderShares(p, B, buy)).toBe(BigInt(Math.floor(shares)));
  });

  it('reads typed amounts: +300, −100, 12.5; refuses the rest', () => {
    expect(parseAmount('+300')).toBe(300_000_000);
    expect(parseAmount('−100')).toBe(-100_000_000);
    expect(parseAmount('12.5')).toBe(12_500_000);
    expect(parseAmount('1,000')).toBe(1_000_000_000);
    expect(parseAmount('abc')).toBeNull();
    expect(parseAmount('0')).toBeNull();
    expect(parseAmount('1.234')).toBeNull();
  });
});

describe('I77-AC6: a Bet never costs more than was shown (review of #78)', () => {
  it('bounds each order by its staged amount and a cent, whatever the price is now', () => {
    expect(orderBound({ amountMicro: 300_000_000 })).toBe(300_010_000n);
    // A sale must still pay its staged proceeds, less the cent.
    expect(orderBound({ amountMicro: -100_000_000 })).toBe(-99_990_000n);
  });

  it('the shares a stage sends cost at most its bound at the price shown, buys and sales alike', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.05, max: 0.95, noNaN: true }),
        fc.integer({ min: 1, max: 500 }),
        fc.boolean(),
        fc.constantFrom('yes' as const, 'no' as const),
        (p, units, sell, side) => {
          const s = { side, amountMicro: (sell ? -1 : 1) * units * 1_000_000 };
          const n = orderShares(p, B, s);
          fc.pre(n !== null);
          const board = [B * logit(p), 0];
          const cost = costToTrade(board, side === 'yes' ? 0 : 1, Number(n), B);
          expect(Math.ceil(cost)).toBeLessThanOrEqual(Number(orderBound(s)));
        },
      ),
    );
  });

  it('says what is wrong with a stage that can’t be an order, and totals buys and sales apart', () => {
    expect(stageProblem(0.5, B, { side: 'yes', amountMicro: 1e15 })).toMatch(/too large/);
    expect(stageProblem(0.5, B, { side: 'yes', amountMicro: -1e15 })).toMatch(/more than the market can pay/);
    expect(stageProblem(0.5, B, { side: 'yes', amountMicro: 300_000_000 })).toBeNull();
    expect(stageTotals([{ amountMicro: 300 }, { amountMicro: 200 }, { amountMicro: -100 }])).toEqual({
      buysMicro: 500,
      salesMicro: 100,
    });
  });
});

describe('I78: the widget lists, totals and places only stages that can be orders', () => {
  it('leaves out a stage with no amount and one whose market is no longer open', () => {
    const stages = [
      { marketId: 'a', side: 'yes' as const, amountMicro: 5_000_000 },
      { marketId: 'b', side: 'no' as const, amountMicro: 0 },
      { marketId: 'closed', side: 'yes' as const, amountMicro: 9_000_000 },
      { marketId: 'c', side: 'yes' as const, amountMicro: -2_000_000 },
    ];
    const shown = placeable(stages, ['a', 'b', 'c']);
    expect(shown.map((s) => s.marketId)).toEqual(['a', 'c']);
    expect(stageTotals(shown)).toEqual({ buysMicro: 5_000_000, salesMicro: 2_000_000 });
    expect(placeable([{ marketId: 'b', side: 'yes' as const, amountMicro: 0 }], ['b'])).toEqual([]);
  });
});
