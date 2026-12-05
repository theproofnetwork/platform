import { describe, expect, it } from 'vitest';
import { curveOf } from '@/lib/maker-ui';
import { liquidity, LS_LMSR_ALPHA, LS_LMSR_TYPE, marginalPrices, marks, poolValue, tradeCost } from '@/lib/ls-lmsr';
import { orderShares, stageForTarget, stagedPrice } from '@/lib/staging';
import { getMaker } from '@/server/makers';

const UNIT = 1_000_000;
const b = 100 * UNIT;

describe('liquidity-sensitive LMSR', () => {
  it('implements the paper’s cost and its marginal prices in shifted inventory coordinates', () => {
    const q = [400 * UNIT, 250 * UNIT] as const;
    const seed = b / (2 * LS_LMSR_ALPHA);
    const depth = LS_LMSR_ALPHA * (q[0] + q[1] + 2 * seed);
    const fromPaper = depth * Math.log(Math.exp((q[0] + seed) / depth) + Math.exp((q[1] + seed) / depth));
    expect(poolValue(q, b)).toBeCloseTo(fromPaper - seed, 5);
    const prices = marginalPrices(q, b);
    expect(prices[0]).toBeCloseTo((tradeCost(q, 0, 100, b) - tradeCost(q, 0, -100, b)) / 200, 8);
    expect(prices[1]).toBeCloseTo((tradeCost(q, 1, 100, b) - tradeCost(q, 1, -100, b)) / 200, 8);
    expect(prices[0] + prices[1]).toBeGreaterThan(1);
    expect(prices[0] + prices[1]).toBeLessThan(1 + 2 * LS_LMSR_ALPHA * Math.LN2);
  });

  it('moves the same-sized purchase less at a deeper balanced inventory', () => {
    const shallow = [0, 0] as const;
    const deep = [400 * UNIT, 400 * UNIT] as const;
    const maker = getMaker(LS_LMSR_TYPE);
    const impact = (q: typeof shallow | typeof deep) =>
      maker.quote(maker.stateOf(b, q.map(BigInt)), 0, BigInt(10 * UNIT)).priceAfter - 0.5;
    expect(liquidity(deep, b)).toBeGreaterThan(liquidity(shallow, b));
    expect(impact(deep)).toBeGreaterThan(0);
    expect(impact(deep)).toBeLessThan(impact(shallow));
  });

  it('sizes a staged buy on the inventory left by a preceding sale', () => {
    const q = [60 * UNIT, 100 * UNIT] as const;
    const curve = curveOf({ maker: LS_LMSR_TYPE, b, outcomes: q.map((n) => ({ sharesMicro: String(n) })) });
    const [p] = marks(q, b);
    const stage = stageForTarget(p, curve, 0, 30 * UNIT, 0.7);
    expect(stage?.before?.sharesMicro).toBe(-30 * UNIT);
    const shares = orderShares(p, curve, stage!);
    expect(shares).toBeGreaterThan(0n);
    const afterSale = [q[0], q[1] - 30 * UNIT] as const;
    expect(Math.abs(tradeCost(afterSale, 0, Number(shares), b) - stage!.amountMicro)).toBeLessThan(1);
    expect(stagedPrice(p, curve, stage!)).toBeCloseTo(0.7, 4);
  });
});
