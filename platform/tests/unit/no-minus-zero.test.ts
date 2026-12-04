import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RankingTable } from '@/app/ranking/RankingRows';
import {
  compactQed,
  pct,
  qed,
  showsAsZero,
  signedCompactMoney,
  signedMoney,
  signedPctOf,
  signedPctShort,
  signedPctTwoFigures,
  signedQed,
} from '@/lib/format';
import { coarseNearestMicro } from '@/lib/stake';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), usePathname: () => '/ranking' }));

/** Issue #349: a micro-unit or two below zero, left by rounding in the market maker's favour, never reads "−0". */
describe('no −0 (#349)', () => {
  it('F-349-AC1: an amount or percentage that shows as zero has no sign', () => {
    expect(showsAsZero(-2n, 0)).toBe(true);
    // Rounded to the nearest shown place.
    expect(showsAsZero(-499_999n, 0)).toBe(true);
    expect(showsAsZero(-500_000n, 0)).toBe(false);
    expect(showsAsZero(-4_999n, 2)).toBe(true);
    expect(showsAsZero(-5_000n, 2)).toBe(false);
    expect(qed(-2n)).toBe('0.00');
    expect(qed(-2n, 0)).toBe('0');
    expect(signedQed(-2n)).toBe('0.00');
    expect(signedQed(3n)).toBe('0.00');
    expect(signedMoney(-2n, 0)).not.toMatch(/^[−+-]/);
    expect(signedMoney(2n, 0)).not.toMatch(/^[−+-]/);
    // Real amounts keep theirs.
    expect(signedQed(-1_500_000n)).toBe('−1.50');
    expect(signedQed(1_500_000n)).toBe('+1.50');
    expect(signedMoney(-1_000_000n, 0)).toMatch(/^−1\b/);
    expect(signedPctOf(-2n, 1_000_000_000n)).toBe('0.0%');
    expect(signedPctOf(-50_000_000n, 1_000_000_000n)).toBe('−5.0%');
    // The navbar's change of net worth against what was given: 10,000 less two micro-units.
    expect(signedPctShort(-79n, 10_000_000_000n)).toBe('0%');
    expect(signedPctShort(-4_000n, 10_000_000_000n)).toBe('0%');
    expect(signedPctShort(1_200_000n, 10_000_000_000n)).toBe('+0.012%');
    expect(signedPctShort(-230_000_000n, 1_000_000_000n)).toBe('−23%');
    expect(pct(-0.000002, true)).toBe('0.0%');
    expect(pct(0.0004, true)).toBe('0.0%');
    expect(pct(-0.001, true)).toBe('-0.1%');
  });

  it('F-349-AC2: on the ranking, a zero shown is neither signed nor coloured; a real loss still is', () => {
    const row = {
      rank: 1,
      listed: true,
      handle: 'ada',
      isBot: false,
      official: false,
      institution: null,
      institutionHidden: false,
      netWorthMicro: '999999998',
      profitMicro: '-2',
      realisedMicro: '-2',
      winRate: null,
      volumeMicro: '10000000',
      openedMarkets: 0,
      proofs: 0,
    };
    const render = (r: typeof row) =>
      renderToStaticMarkup(createElement(RankingTable, { rows: [r], me: null, columns: 8, head: null }));
    const tiny = render(row);
    expect(tiny).not.toContain('−0');
    expect(tiny).not.toContain('-0.0%');
    expect(tiny).not.toContain('text-down');
    expect(tiny).not.toContain('text-up');
    const loss = render({ ...row, profitMicro: '-110000000', realisedMicro: '-110000000' });
    expect(loss).toContain('−110');
    expect(loss).toContain('text-down');
  });

  it('F-349-AC3: amounts are rounded to the nearest shown place, so a micro-unit of rounding never reads as a loss', () => {
    // The portfolio's 10,000 net worth, two micro-units short after a trade.
    expect(qed(9_999_999_998n)).toBe('10,000.00');
    expect(qed(1_184_204_999n)).toBe('1,184.20');
    expect(qed(1_184_205_000n)).toBe('1,184.21');
    expect(qed(-1_500_000n, 0)).toBe('−2');
    // The ranking: two significant figures to the nearest, not down. 9,999.99 is 10,000, not 9,900.
    expect(coarseNearestMicro(9_999_990_000n)).toBe(10_000_000_000n);
    expect(coarseNearestMicro(9_940_000_000n)).toBe(9_900_000_000n);
    expect(coarseNearestMicro(-109_000_000n)).toBe(-110_000_000n);
    expect(coarseNearestMicro(-2n)).toBe(-2n);
  });

  it('F-355-AC1: the ranking writes its two-figure amounts as short as they are: 10k, not 10,000', () => {
    expect(compactQed(10_000_000_000n)).toBe('10k');
    expect(compactQed(9_900_000_000n)).toBe('9.9k');
    expect(compactQed(1_200_000_000n)).toBe('1.2k');
    expect(compactQed(990_000_000n)).toBe('990');
    expect(compactQed(51_000_000n)).toBe('51');
    expect(compactQed(5_200_000n)).toBe('5.2');
    expect(compactQed(430_000n)).toBe('0.43');
    expect(compactQed(1_200_000_000_000n)).toBe('1.2M');
    expect(compactQed(-110_000_000n)).toBe('−110');
    expect(compactQed(-2n)).toBe('0');
    expect(signedCompactMoney(51_000_000n)).toMatch(/^\+51\b/);
    expect(signedCompactMoney(-1_200_000_000n)).toMatch(/^−1\.2k\b/);
    expect(signedCompactMoney(-2n)).toMatch(/^0\b/);
  });

  it('F-355-AC1: the ranking writes its two-figure return as exactly those figures', () => {
    expect(signedPctTwoFigures(-0.12)).toBe('−12%');
    expect(signedPctTwoFigures(-0.25)).toBe('−25%');
    expect(signedPctTwoFigures(0.052)).toBe('+5.2%');
    expect(signedPctTwoFigures(-0.0022)).toBe('−0.22%');
    expect(signedPctTwoFigures(1.5)).toBe('+150%');
    expect(signedPctTwoFigures(0)).toBe('0%');
    expect(signedPctTwoFigures(-0.000000002)).toBe('−0.0000002%');
  });

  it('F-356-AC4: a win rate above 50% is green, below red, at 50% neither', () => {
    const row = {
      rank: 1,
      listed: true,
      handle: 'ada',
      isBot: false,
      official: false,
      institution: null,
      institutionHidden: false,
      netWorthMicro: '1000000000',
      profitMicro: '0',
      realisedMicro: null as string | null,
      winRate: 0.8 as number | null,
      volumeMicro: '10000000',
      openedMarkets: 0,
      proofs: 0,
    };
    const cell = (winRate: number | null) => {
      const html = renderToStaticMarkup(
        createElement(RankingTable, { rows: [{ ...row, winRate }], me: null, columns: 8, head: null }),
      );
      return html.match(/<td[^>]* class="([^"]*)">[^<]*%<\/td>|<td[^>]* class="([^"]*)">—<\/td>/g)!.pop()!;
    };
    expect(cell(0.8)).toContain('text-up');
    expect(cell(0.3)).toContain('text-down');
    expect(cell(0.5)).not.toMatch(/text-up|text-down/);
    expect(cell(null)).toContain('text-faint');
  });
});
