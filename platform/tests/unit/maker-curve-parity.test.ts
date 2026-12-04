import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LMSR_UI } from '@/lib/lmsr-ui';
import {
  betToPrice,
  expectedGain,
  liquidityUnits,
  lmsrCurve,
  logit,
  priceAfterSpend,
  sharesBetween,
  sigmoid,
} from '@/lib/lmsr-curve';
import { depthSummary } from '@/lib/market-depth';
import { curveOf, makerUi, weightOf } from '@/lib/maker-ui';
import {
  beliefOf,
  legStart,
  orderShares,
  stageForBelief,
  stageForTarget,
  stageProblem,
  stagedPrice,
  stagedShares,
  type Leg,
} from '@/lib/staging';

/**
 * Issue #408: the LMSR's closed forms moved out of `lib/forecast.ts`, `lib/market-depth.ts` and `lib/staging.ts` into
 * the maker's descriptor (`lib/lmsr-curve.ts`, `lib/lmsr-ui.ts`) without a change in a number. The fixture holds what
 * those functions returned for a fixed grid of inputs BEFORE the move (1,472 values, written once from the code of
 * #77, #78 and #386, as it was); each is compared exactly, so a change in one digit fails. If one has to change, it is
 * the market's display that changed, and that is a decision, not a refactor.
 */

const golden: Record<string, unknown> = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'lmsr-curve-golden.json'), 'utf8'),
);

/** A value as the fixture holds it: JSON turns `NaN` and `Infinity` into `null`. */
const stored = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));

const ps = [0.02, 0.25, 0.5, 0.9, 0.98];
const targets = [0.01, 0.3, 0.5, 0.8, 0.9999];
const bs = [50_000_000, 144_269_504.0888963, 720_808_000.5];
const sides = ['yes', 'no'] as const;
const costs = [1_000_000, 250_000_000, 1_000_000_000, -5_000_000, -80_000_000, -2_000_000_000];
const shares = [1_000_000, 12_345_678, 300_000_000, -4_000_000, -90_000_000];
const legs: Leg[] = [
  { side: 'yes', amountMicro: 5_000_000 },
  { side: 'no', amountMicro: 12_340_000 },
  { side: 'yes', amountMicro: -3_000_000, sharesMicro: -6_000_000 },
  { side: 'no', amountMicro: -20_000_000, sharesMicro: -40_000_000 },
  { side: 'yes', amountMicro: 900_000_000 },
  { side: 'no', amountMicro: -900_000_000, sharesMicro: -1_800_000_000 },
];
const key = (...a: unknown[]) => a.join('|');

/** What the grid yields now, through the descriptor's curve and depth model, under the keys the fixture has. */
function now(): Record<string, unknown> {
  const g: Record<string, unknown> = {};
  for (const b of bs) {
    const curve = lmsrCurve(b);
    for (const p of ps) {
      for (const q of targets) {
        g[key('betToPrice', p, q, b)] = curve.betToPrice(p, q);
        for (const side of sides) g[key('sharesBetween', p, q, side, b)] = curve.sharesBetween(p, q, side);
        g[key('expectedGain', q, p, b)] = expectedGain(q, p, b);
      }
      for (const side of sides)
        for (const c of costs) g[key('priceAfterSpend', p, side, c, b)] = curve.priceAfterSpend(p, side, c);
      for (const s of shares) g[key('priceAfterShares', p, s, b)] = curve.priceAfterShares(p, s);
      legs.forEach((l, i) => {
        const staged = {
          ...l,
          ...(i % 2 === 0 ? { before: { side: 'no' as const, amountMicro: -2_000_000, sharesMicro: -3_000_000 } } : {}),
        };
        g[key('stagedPrice', p, i, b)] = stagedPrice(p, curve, staged);
        g[key('stagedShares', p, i, b)] = stagedShares(p, curve, staged);
        g[key('legStart', p, i, b)] = legStart(p, curve, staged);
        g[key('beliefOf', p, i, b)] = beliefOf(p, curve, staged);
        g[key('orderShares', p, i, b)] = String(orderShares(p, curve, staged));
        g[key('stageProblem', p, i, b)] = stageProblem(p, curve, staged);
      });
      for (const q of targets) {
        g[key('stageForBelief', p, q, b)] = stageForBelief(p, q, curve);
        g[key('stageForTarget0', p, q, b)] = stageForTarget(p, curve, 0, 0, q);
        g[key('stageForTargetYes', p, q, b)] = stageForTarget(p, curve, 25_000_000, 0, q);
        g[key('stageForTargetNo', p, q, b)] = stageForTarget(p, curve, 0, 60_000_000, q);
      }
    }
  }
  const model = LMSR_UI.depthModel;
  for (const k of [48_000_000n, 100_000_000n, 250_000_000n, 500_000_000n, 1_000_000_000n]) {
    g[key('liquidityUnits', k)] = liquidityUnits(k);
    g[key('depthSummary', k)] = depthSummary(model, k);
    for (const p of [0.1, 0.5, 0.83]) {
      g[key('pointsPerShare', k, p)] = model.pointsPerShare(k, p);
      for (const u of [1, 10, 100]) g[key('priceAfterBuy', k, u, p)] = model.priceAfterBuy(k, u, p);
    }
  }
  for (const w of [0.5, 0.6, 0.75, 0.9, 0.99, 0.2, 0.01]) g[key('lossShare', w)] = model.lossShare(w);
  return g;
}

describe('F-408-parity-curve: the LMSR’s closed forms are the same numbers behind the descriptor', () => {
  const actual = now();

  it('the grid is the fixture’s: nothing was added or dropped without writing the fixture again', () => {
    expect(Object.keys(actual).sort()).toEqual(Object.keys(golden).sort());
    expect(Object.keys(golden)).toHaveLength(1472);
  });

  for (const name of [
    'betToPrice',
    'sharesBetween',
    'expectedGain',
    'priceAfterSpend',
    'priceAfterShares',
    'stagedPrice',
    'stagedShares',
    'legStart',
    'beliefOf',
    'orderShares',
    'stageProblem',
    'stageForBelief',
    'stageForTarget0',
    'stageForTargetYes',
    'stageForTargetNo',
    'liquidityUnits',
    'depthSummary',
    'pointsPerShare',
    'priceAfterBuy',
    'lossShare',
  ]) {
    it(`${name}: every value of the grid is exactly what it was`, () => {
      const keys = Object.keys(golden).filter((k) => k.split('|')[0] === name);
      expect(keys.length).toBeGreaterThan(0);
      for (const k of keys) expect(stored(actual[k]), k).toEqual(golden[k]);
    });
  }

  it('the plain functions the curve is built from agree with it, and the descriptor hands out that curve', () => {
    const b = 144_269_504.0888963;
    const curve = lmsrCurve(b);
    expect(curve.betToPrice(0.4, 0.7)).toEqual(betToPrice(0.4, 0.7, b));
    expect(curve.priceAfterSpend(0.4, 'no', 3e6)).toBe(priceAfterSpend(0.4, 'no', 3e6, b));
    expect(curve.sharesBetween(0.4, 0.7, 'yes')).toBe(sharesBetween(0.4, 0.7, 'yes', b));
    expect(curve.priceAfterShares(0.4, 2e6)).toBe(sigmoid(logit(0.4) + 2e6 / b));
    const market = { maker: 'lmsr', b };
    expect(curveOf(market).betToPrice(0.4, 0.7)).toEqual(curve.betToPrice(0.4, 0.7));
    expect(makerUi('lmsr')).toBe(LMSR_UI);
  });

  it('a market’s weight in the forecast is its liquidity b, as it was', () => {
    for (const b of bs) expect(weightOf({ maker: 'lmsr', b })).toBe(b);
  });
});
