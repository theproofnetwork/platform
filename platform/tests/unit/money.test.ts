import { describe, expect, it } from 'vitest';
import { costToMicro, formatMicro, microToFloat, microToUnits, sharesToMicro, unitsToMicro } from '@/lib/money';

describe('money', () => {
  it('rounds every cost in the house favour, in both directions', () => {
    // A buy: the trader pays the extra fraction.
    expect(costToMicro(10.2)).toBe(11n);
    expect(costToMicro(10.0)).toBe(10n);
    // A sell: the trader receives the smaller amount.
    expect(costToMicro(-10.2)).toBe(-10n);
    expect(costToMicro(-10.8)).toBe(-10n);
  });

  it('rounds shares to nearest, half away from zero', () => {
    expect(sharesToMicro(10.5)).toBe(11n);
    expect(sharesToMicro(-10.5)).toBe(-11n);
    expect(sharesToMicro(10.4)).toBe(10n);
  });

  it('converts units and back', () => {
    expect(unitsToMicro(1.5)).toBe(1_500_000n);
    expect(unitsToMicro(-0.000001)).toBe(-1n);
    expect(microToUnits(1_500_000n)).toBe(1.5);
    expect(microToFloat(1_500_000n)).toBe(1_500_000);
  });

  it('refuses to guess past the safe integer range rather than lose units', () => {
    expect(() => costToMicro(Number.MAX_SAFE_INTEGER * 2)).toThrow(RangeError);
    expect(() => microToFloat(2n ** 60n)).toThrow(RangeError);
    expect(() => costToMicro(Infinity)).toThrow(RangeError);
  });

  it('formats', () => {
    expect(formatMicro(1_500_000n)).toBe('1.50');
    expect(formatMicro(-1_500_000n)).toBe('-1.50');
    expect(formatMicro(999_999n, 6)).toBe('0.999999');
    expect(formatMicro(1_500_000n, 0)).toBe('1');
  });
});

describe('parseUnits', () => {
  it('parses what people type, exactly', async () => {
    const { parseUnits } = await import('@/lib/money');
    expect(parseUnits('12')).toBe(12_000_000n);
    expect(parseUnits('0.5')).toBe(500_000n);
    expect(parseUnits('.25')).toBe(250_000n);
    expect(parseUnits('1,000.000001')).toBe(1_000_000_001n);
    expect(parseUnits(' 3. ')).toBe(3_000_000n);
  });

  it('refuses anything else', async () => {
    const { parseUnits } = await import('@/lib/money');
    for (const bad of ['', '.', '-1', '1e3', '0.0000001', 'abc', '1.2.3']) expect(parseUnits(bad)).toBeNull();
  });

  it('I48: reads a comma only as a thousands separator, and says what is wrong', async () => {
    const { parseAmount, parseUnits } = await import('@/lib/money');
    expect(parseUnits('1,000')).toBe(1_000_000_000n);
    expect(parseUnits('12,500.5')).toBe(12_500_500_000n);
    expect(parseUnits('1,000,000')).toBe(1_000_000_000_000n);
    for (const comma of ['1,5', '1,50', '1.000,50', '1,0000', ',5', '10,00.5']) {
      expect(parseUnits(comma)).toBeNull();
      expect(parseAmount(comma)).toEqual({ problem: 'Use a dot for decimals, e.g. 1.5.' });
    }
    expect(parseAmount('')).toEqual({ problem: 'Enter an amount.' });
    expect(parseAmount('abc')).toEqual({ problem: 'Enter a number, e.g. 25 or 2.5.' });
    expect(parseAmount('0.0000001')).toEqual({ problem: 'At most 6 decimals.' });
  });

  it('#214: says a negative amount is negative, with either minus sign, rather than "enter a number"', async () => {
    const { parseAmount, parseUnits } = await import('@/lib/money');
    for (const negative of ['-5', '−5', '–5', ' - 5', '-1,000', '-0.5']) {
      expect(parseAmount(negative)).toEqual({ problem: "An amount can't be negative." });
      expect(parseUnits(negative)).toBeNull();
    }
  });
});
