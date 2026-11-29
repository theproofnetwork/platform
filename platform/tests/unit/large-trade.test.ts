import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LargeTradeWarning } from '@/app/problems/[slug]/LargeTradeWarning';
import { betStep, LARGE_BALANCE_SHARE, LARGE_MOVE, largeTrade, type PriceMove } from '@/lib/large-trade';
import { stageForBelief, stagedPrice } from '@/lib/staging';

const B = 700_000_000; // b = 700 \$ in micro-units
const move = (from: number, to: number, marketId = 'm1'): PriceMove => ({ marketId, from, to });

describe('I93: a trade is large when it moves a price over 30 points or spends over half the balance', () => {
  it('the limits are the case study’s: 30 points, half the balance', () => {
    expect(LARGE_MOVE).toBe(0.3);
    expect(LARGE_BALANCE_SHARE).toBe(0.5);
  });

  it('a move of 30 points or less is ordinary, one over 30 is large, up or down', () => {
    expect(largeTrade([move(0.2, 0.5)], 0, null)).toBeNull();
    expect(largeTrade([move(0.2, 0.49)], 0, null)).toBeNull();
    expect(largeTrade([move(0.2, 0.52)], 0, null)).toEqual({ moves: [move(0.2, 0.52)], balanceShare: null });
    expect(largeTrade([move(0.8, 0.45)], 0, null)?.moves).toEqual([move(0.8, 0.45)]);
  });

  it('lists only the large moves among several staged trades', () => {
    const t = largeTrade([move(0.2, 0.3, 'a'), move(0.1, 0.6, 'b')], 0, null);
    expect(t?.moves.map((m) => m.marketId)).toEqual(['b']);
  });

  it('spending half the balance is ordinary, a micro-unit more is large', () => {
    expect(largeTrade([], 500_000_000, '1000000000')).toBeNull();
    expect(largeTrade([], 500_000_001, '1000000000')?.balanceShare).toBeCloseTo(0.5, 6);
    expect(largeTrade([], 600_000_000, '1000000000')).toEqual({ moves: [], balanceShare: 0.6 });
  });

  it('counts what is spent net of sales, which are placed first', () => {
    // Buys 700, sales 400: 300 of a 1000 balance.
    expect(largeTrade([], 700_000_000 - 400_000_000, '1000000000')).toBeNull();
    // Sales taking in more than the buys spend are never over the balance.
    expect(largeTrade([], -200_000_000, '1000000000')).toBeNull();
  });

  it('without a known balance, or with none, judges the price moves alone', () => {
    expect(largeTrade([], 50_000_000, null)).toBeNull();
    expect(largeTrade([], 50_000_000, '0')).toBeNull();
    expect(largeTrade([move(0.1, 0.9)], 50_000_000, '0')?.balanceShare).toBeNull();
  });

  it('a stage dragged 40 points on a b = 700 market is large, one dragged 20 points is not', () => {
    const big = stageForBelief(0.2, 0.6, B)!;
    const small = stageForBelief(0.2, 0.4, B)!;
    const at = (s: typeof big) => [move(0.2, stagedPrice(0.2, B, s)!)];
    expect(largeTrade(at(big), big.amountMicro, null)).not.toBeNull();
    expect(largeTrade(at(small), small.amountMicro, null)).toBeNull();
  });
});

describe('I93: Bet places ordinary trades at once, and a large one on the second press', () => {
  const large = largeTrade([move(0.2, 0.55)], 0, null);

  it('an ordinary trade places on the first press', () => {
    expect(betStep(null, false)).toBe('place');
  });

  it('a large trade warns on the first press and places on the second', () => {
    expect(betStep(large, false)).toBe('warn');
    expect(betStep(large, true)).toBe('place');
  });
});

describe('I93: the warning before a large trade', () => {
  const labelOf = (id: string) => (id === 'm1' ? '31.12.26' : id);
  const render = (trade: ReturnType<typeof largeTrade>) =>
    renderToStaticMarkup(createElement(LargeTradeWarning, { id: 'large-trade', trade, labelOf }));

  it('shows nothing for an ordinary trade', () => {
    expect(render(largeTrade([move(0.2, 0.3)], 100_000_000, '1000000000'))).toBe('');
  });

  it('shows the price impact of each large move, announced at once', () => {
    const html = render(largeTrade([move(0.2, 0.55)], 0, null));
    expect(html).toContain('role="alert"');
    expect(html).toContain('id="large-trade"');
    expect(html).toContain('This is a large trade.');
    expect(html).toContain('31.12.26: YES 20% → 55%, a move of 35 points.');
    expect(html).toContain('Press Bet anyway to place it');
    expect(html).not.toContain('of your balance');
  });

  it('shows the share of the balance when that is over half', () => {
    const html = render(largeTrade([], 600_000_000, '1000000000'));
    expect(html).toContain('It spends 60% of your balance.');
    expect(html).not.toContain('points');
  });
});
