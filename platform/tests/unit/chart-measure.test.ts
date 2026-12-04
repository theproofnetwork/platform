import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PriceChart } from '@/components/PriceChart';
import { axisStart, dayChange, daysText, pointsText, priceChange, signed } from '@/lib/chart-measure';

const at = (d: number, h = 0) => new Date(Date.UTC(2026, 10, d, h)).toISOString();

describe('#387: where the time axis starts', () => {
  it('F-387-AC1: the earliest market creation of a problem with several markets, in any order', () => {
    const markets = [
      { createdAt: at(12, 8) },
      { createdAt: at(3, 18) },
      { createdAt: at(20) },
      { createdAt: at(3, 19) },
    ];
    expect(axisStart(markets, Date.UTC(2026, 11, 4))).toBe(Date.UTC(2026, 10, 3, 18));
    expect(axisStart([...markets].reverse(), 0)).toBe(Date.UTC(2026, 10, 3, 18));
  });

  it('F-387-AC1: one market starts at its own creation; none at the fallback; a bad date is skipped', () => {
    expect(axisStart([{ createdAt: at(9, 6) }], 1)).toBe(Date.UTC(2026, 10, 9, 6));
    expect(axisStart([], 123)).toBe(123);
    expect(axisStart([{ createdAt: 'soon' }, { createdAt: at(9) }], 1)).toBe(Date.UTC(2026, 10, 9));
    expect(axisStart([{ createdAt: 'soon' }], 77)).toBe(77);
  });

  // The history chart spaced by time started just before its first fill, 44 hours after the markets opened, while the
  // slider under it started at the markets' creation: the first two days of the slider moved nothing.
  it('F-387-AC1: the history chart spaced by time starts where it is told, not before its first fill', () => {
    const points = [
      { at: at(3, 14), prices: [0.5] },
      { at: at(3, 15), prices: [0.4] },
      { at: at(3, 21), prices: [0.3] },
    ];
    const text = (from?: number) =>
      renderToStaticMarkup(createElement(PriceChart, { points, labels: ['YES'], linear: true, from }));
    // Told to start at the creation of the first market, 1 Nov: "01.11" at the left end.
    expect(text(Date.UTC(2026, 10, 1, 18))).toContain('>01.11<');
    // Not told: just before the first fill, on the 3rd.
    expect(text()).not.toContain('>01.11<');
    expect(text()).toContain('>3 Nov, 14:24 UTC<');
  });
});

describe('#387: the change between two points of a drag', () => {
  it('F-387-AC2: price points, between the prices as the chart writes them', () => {
    expect(priceChange(0.45, 0.4)).toBe(-5);
    expect(priceChange(0.4, 0.45)).toBe(5);
    expect(priceChange(0.5, 0.5)).toBe(0);
    // 45% (0.449) to 40% (0.404): the two labels say −5, not the −4.5 behind them.
    expect(priceChange(0.449, 0.404)).toBe(-5);
    expect(priceChange(0.5, 1)).toBe(50);
  });

  it('F-387-AC2: no change where a line has no price at one end', () => {
    expect(priceChange(null, 0.4)).toBeNull();
    expect(priceChange(0.4, null)).toBeNull();
    expect(priceChange(null, null)).toBeNull();
  });

  it('F-387-AC2: days, signed, a part of a day rounded to the nearest', () => {
    const d = (n: number) => Date.UTC(2026, 11, n);
    expect(dayChange(d(1), d(13))).toBe(12);
    expect(dayChange(d(13), d(1))).toBe(-12);
    expect(dayChange(d(5), d(5))).toBe(0);
    expect(dayChange(d(1), d(1) + 13 * 3_600_000)).toBe(1);
    expect(dayChange(d(1), d(1) + 11 * 3_600_000)).toBe(0);
  });

  it('F-387-AC2: written with a minus sign, none on zero, one day singular', () => {
    expect(signed(5)).toBe('+5');
    expect(signed(-5)).toBe('−5');
    expect(signed(0)).toBe('0');
    expect(pointsText(-5)).toBe('−5 pts');
    expect(pointsText(0)).toBe('0 pts');
    expect(daysText(12)).toBe('+12 days');
    expect(daysText(1)).toBe('+1 day');
    expect(daysText(-1)).toBe('−1 day');
    expect(daysText(0)).toBe('0 days');
  });
});
