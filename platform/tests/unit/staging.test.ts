import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { costToTrade } from '@/lib/lmsr';
import { lmsrCurve, logit } from '@/lib/lmsr-curve';
import {
  betBlocked,
  boundNote,
  CENT_MICRO,
  ORDER_TOLERANCE_MICRO,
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

const B = 700_000_000; // b = 700 $ in micro-units
const CURVE = lmsrCurve(B);

describe('I77-AC6: the trading widget stages bets that move each market to the belief', () => {
  it('dragging a market to a belief stages the bet whose price after is that belief, to the cent', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.02, max: 0.98, noNaN: true }),
        fc.double({ min: 0.02, max: 0.98, noNaN: true }),
        (p, q) => {
          const s = stageForBelief(p, q, CURVE);
          if (!s) {
            expect(Math.abs(q - p)).toBeLessThan(0.01);
            return;
          }
          expect(s.amountMicro).toBeGreaterThan(0);
          expect(s.side).toBe(q > p ? 'yes' : 'no');
          // A cent's rounding moves the price by far less than a tenth of a point.
          expect(Math.abs(stagedPrice(p, CURVE, s)! - q)).toBeLessThan(1e-3);
        },
      ),
    );
  });

  it('a staged spend buys the shares the LMSR prices at that spend; a sale sells shares for its proceeds', () => {
    const p = 0.31;
    const board = [B * logit(p), 0];
    const buy = { side: 'yes' as const, amountMicro: 300_000_000 };
    const shares = stagedShares(p, CURVE, buy)!;
    expect(costToTrade(board, 0, shares, B)).toBeCloseTo(300_000_000, 0);
    const sell = { side: 'yes' as const, amountMicro: -100_000_000 };
    const sold = stagedShares(p, CURVE, sell)!;
    expect(sold).toBeLessThan(0);
    expect(costToTrade(board, 0, sold, B)).toBeCloseTo(-100_000_000, 0);
    expect(orderShares(p, CURVE, buy)).toBe(BigInt(Math.floor(shares)));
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
          const n = orderShares(p, CURVE, s);
          fc.pre(n !== null);
          const board = [B * logit(p), 0];
          const cost = costToTrade(board, side === 'yes' ? 0 : 1, Number(n), B);
          expect(Math.ceil(cost)).toBeLessThanOrEqual(Number(orderBound(s)));
        },
      ),
    );
  });

  it('says what is wrong with a stage that can’t be an order, and totals buys and sales apart', () => {
    expect(stageProblem(0.5, CURVE, { side: 'yes', amountMicro: 1e15 })).toMatch(/too large/);
    expect(stageProblem(0.5, CURVE, { side: 'yes', amountMicro: -1e15 })).toMatch(/more than the market can pay/);
    expect(stageProblem(0.5, CURVE, { side: 'yes', amountMicro: 300_000_000 })).toBeNull();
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

describe('I78: a "?" stage stays until Bet resolves it, and Bet says why it is disabled (#98 review)', () => {
  const stage = (marketId: string, amountMicro: number) => ({ marketId, side: 'yes' as const, amountMicro });

  it('keeps a stage whose order got no answer even after its market closed, so Bet can replay it', () => {
    expect(placeable([stage('closed', 5_000_000)], [], ['closed']).map((s) => s.marketId)).toEqual(['closed']);
    // Without a try in doubt, a closed market's stage can't be placed.
    expect(placeable([stage('closed', 5_000_000)], [], [])).toEqual([]);
  });

  it('says why nothing can be placed, and nothing when something can', () => {
    expect(betBlocked([], ['a'])).toBeNull(); // the widget already says how to stage (#158)
    expect(betBlocked([stage('a', 0)], ['a'])).toMatch(/type an amount/i);
    expect(betBlocked([stage('closed', 5_000_000)], ['a'])).toMatch(/market has closed/i);
    expect(betBlocked([stage('closed', 5_000_000)], [], ['closed'])).toBeNull();
    expect(betBlocked([stage('a', 5_000_000)], ['a'])).toBeNull();
  });
});

describe('I78: the note under Bet says the bound orderBound sends (#98 review)', () => {
  const cents = ORDER_TOLERANCE_MICRO / CENT_MICRO;
  const tolerance = `${cents} ${cents === 1 ? 'cent' : 'cents'}`;

  it('matches orderBound: a buy at most its amount plus the tolerance, a sale at least its amount less it', () => {
    expect(orderBound({ amountMicro: 300_000_000 })).toBe(300_000_000n + BigInt(ORDER_TOLERANCE_MICRO));
    expect(orderBound({ amountMicro: -300_000_000 })).toBe(-300_000_000n + BigInt(ORDER_TOLERANCE_MICRO));
    expect(boundNote([{ amountMicro: 1 }, { amountMicro: 2 }])).toBe(
      `One order per market: no buy costs more than its amount staged plus ${tolerance}.`,
    );
    expect(boundNote([{ amountMicro: -1 }, { amountMicro: -2 }])).toBe(
      `One order per market: no sale pays less than its amount staged minus ${tolerance}.`,
    );
    expect(boundNote([{ amountMicro: 1 }, { amountMicro: -2 }])).toBe(
      `One order per market: no buy costs more than its amount staged plus ${tolerance}, and no sale pays less than its amount staged minus ${tolerance}.`,
    );
    expect(tolerance).toBe('1 cent');
  });
});
