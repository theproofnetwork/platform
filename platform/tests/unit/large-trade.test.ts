import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LargeTradeWarning } from '@/app/problems/[slug]/LargeTradeWarning';
import {
  LARGE_BALANCE_SHARE,
  LARGE_PRICE_MOVE,
  largeTrade,
  movePoints,
  tradeStep,
  type PriceMove,
} from '@/lib/large-trade';
import { stageForBelief, stagedPrice } from '@/lib/staging';

const B = 700_000_000; // b = 700 in micro-units
const BALANCE = '1000000000'; // 1000
const move = (from: number, to: number, marketId = 'm1', outcome: 'yes' | 'no' = 'yes'): PriceMove => ({
  marketId,
  outcome,
  from,
  to,
});
const render = (trade: ReturnType<typeof largeTrade>, labelOf?: (id: string) => string) =>
  renderToStaticMarkup(
    createElement(LargeTradeWarning, { id: 'large-trade', trade, confirm: 'Trade anyway', labelOf }),
  );

describe('large trades (#93)', () => {
  it('F-93-AC1: an ordinary trade, below both thresholds, places on the first press with no warning', () => {
    // 20 points and 40% of the balance: under both.
    const t = largeTrade([move(0.4, 0.6)], 400_000_000n, BALANCE);
    expect(t).toBeNull();
    expect(tradeStep(t, false)).toBe('place');
    expect(render(t)).toBe('');
    // A sale that takes in money is never large for the balance.
    expect(largeTrade([move(0.6, 0.5)], -300_000_000n, BALANCE)).toBeNull();
    // Signed out or with no balance: only the price move counts.
    expect(largeTrade([move(0.4, 0.5)], 50_000_000n, null)).toBeNull();
    expect(largeTrade([move(0.4, 0.5)], 50_000_000n, '0')).toBeNull();
  });

  it('F-93-AC2: a move of at least 30 points, up or down, on Yes or No, warns first and places on the confirm', () => {
    expect(largeTrade([move(0.2, 0.49)], 0n, null)).toBeNull();
    // Exactly 30 points is large, whatever the float subtraction gives (0.8 − 0.5 = 0.30000000000000004).
    for (const [from, to] of [
      [0.2, 0.5],
      [0.8, 0.5],
      [0.25, 0.55],
      [0.55, 0.25],
    ])
      expect(largeTrade([move(from, to)], 0n, null)).toEqual({ moves: [move(from, to)], balanceShare: null });
    expect(largeTrade([move(0.7, 0.3, 'm1', 'no')], 0n, BALANCE)?.moves).toEqual([move(0.7, 0.3, 'm1', 'no')]);
    // Among several markets, only the large moves are named.
    expect(largeTrade([move(0.2, 0.3, 'a'), move(0.1, 0.6, 'b')], 0n, null)?.moves.map((m) => m.marketId)).toEqual([
      'b',
    ]);

    const t = largeTrade([move(0.2, 0.55)], 0n, null);
    expect(tradeStep(t, false)).toBe('warn');
    expect(tradeStep(t, true)).toBe('place');

    const html = render(t);
    expect(html).toContain('Large trade.');
    expect(html).toContain('It moves YES from 20% to 55%, 35 points.');
    expect(html).toContain('Press Trade anyway to place it');
    expect(html).not.toContain('of your balance');
  });

  it('F-93-AC2: the timeline widget names each large move by its due date', () => {
    const html = render(largeTrade([move(0.2, 0.6, 'a'), move(0.5, 0.55, 'b')], 0n, null), (id) =>
      id === 'a' ? '31.12.26' : id,
    );
    expect(html).toContain('31.12.26: YES from 20% to 60%, 40 points.');
    expect(html).not.toContain('b:');
  });

  it('F-93-AC2: a stage dragged 40 points on a b = 700 market is large, one dragged 20 points is not', () => {
    const big = stageForBelief(0.2, 0.6, B)!;
    const small = stageForBelief(0.2, 0.4, B)!;
    const at = (s: typeof big) => [move(0.2, stagedPrice(0.2, B, s)!)];
    expect(largeTrade(at(big), BigInt(big.amountMicro), null)).not.toBeNull();
    expect(largeTrade(at(small), BigInt(small.amountMicro), null)).toBeNull();
  });

  it('F-93-AC3: spending over half the balance, net of sales, warns and needs a confirm', () => {
    expect(largeTrade([], 500_000_000n, BALANCE)).toBeNull();
    expect(largeTrade([], 500_000_001n, BALANCE)?.balanceShare).toBeCloseTo(0.5, 6);
    const t = largeTrade([], 600_000_000n, BALANCE);
    expect(t).toEqual({ moves: [], balanceShare: 0.6 });
    expect(tradeStep(t, false)).toBe('warn');
    expect(tradeStep(t, true)).toBe('place');
    // Buys of 700 with sales of 400 spend 300: ordinary.
    expect(largeTrade([], 700_000_000n - 400_000_000n, BALANCE)).toBeNull();

    const html = render(t);
    expect(html).toContain('Large trade.');
    expect(html).toContain('It spends 60% of your balance.');
    expect(html).not.toContain('points');
  });

  it('F-93-AC4: the thresholds are two documented constants, in one place', () => {
    expect(LARGE_PRICE_MOVE).toBe(0.3);
    expect(LARGE_BALANCE_SHARE).toBe(0.5);
    expect(movePoints(move(0.2, 0.55))).toBe(35);
    const src = readFileSync(new URL('../../src/lib/large-trade.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/\/\*\*[^*]*30 percentage points\. \*\/\nexport const LARGE_PRICE_MOVE = 0\.3;/);
    expect(src).toMatch(/\/\*\*[^*]*half\. \*\/\nexport const LARGE_BALANCE_SHARE = 0\.5;/);
    const arch = readFileSync(new URL('../../ARCHITECTURE.md', import.meta.url), 'utf8');
    expect(arch).toContain('LARGE_PRICE_MOVE');
    expect(arch).toContain('LARGE_BALANCE_SHARE');
  });

  it('F-93-AC4: the warning is words and an alert, not colour alone, and the confirm is a button, not a dialog', () => {
    const html = render(largeTrade([move(0.2, 0.55)], 600_000_000n, BALANCE));
    expect(html).toContain('role="alert"');
    expect(html).toContain('id="large-trade"');
    // The icon is decoration; the words say it.
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
    expect(html).toContain('Large trade.');
    for (const f of ['TradeBox', 'TradingWidget', 'LargeTradeWarning']) {
      const src = readFileSync(new URL(`../../src/app/problems/[slug]/${f}.tsx`, import.meta.url), 'utf8');
      expect(src).not.toMatch(/window\.confirm|\bconfirm\(|alert\(/);
    }
  });
});
