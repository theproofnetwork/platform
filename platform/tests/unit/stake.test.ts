import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { payoutReturn } from '@/lib/format';
import { coarseStakeMicro, STAKE_DIGITS, stakeInput, stakeProblem } from '@/lib/stake';

describe('coarseStakeMicro', () => {
  it('rounds down to two significant figures', () => {
    expect(coarseStakeMicro(254_312_877n)).toBe(250_000_000n);
    expect(coarseStakeMicro(8_734_000n)).toBe(8_700_000n);
    expect(coarseStakeMicro(43_800n)).toBe(43_000n);
    expect(coarseStakeMicro(7n)).toBe(7n);
    expect(coarseStakeMicro(0n)).toBe(0n);
  });

  it('is positive, never more than held, and keeps at most two significant figures', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 10n ** 18n }), (held) => {
        const shown = coarseStakeMicro(held);
        expect(shown > 0n).toBe(true);
        expect(shown <= held).toBe(true);
        expect(shown.toString().replace(/0+$/, '').length <= STAKE_DIGITS).toBe(true);
      }),
    );
  });
});

describe('the trade box', () => {
  it('I48: says why a stake can’t be placed, and refuses less than a cent', () => {
    expect(stakeProblem('100')).toBeNull();
    expect(stakeProblem('0.01')).toBeNull();
    expect(stakeProblem('1,000.5')).toBeNull();
    expect(stakeProblem('1,5')).toBe('Use a dot for decimals, e.g. 1.5.');
    expect(stakeProblem('0.0001')).toBe('The smallest stake is 0.01\u00a0$𝕚.');
    expect(stakeProblem('0')).toBe('The smallest stake is 0.01\u00a0$𝕚.');
    expect(stakeProblem('')).toBe('Enter an amount.');
  });

  it('I48: shows the payout’s return always as a multiple', () => {
    expect(payoutReturn(2_760_000n, 1_000_000n)).toBe('×2.76');
    expect(payoutReturn(1_810_000n, 1_000_000n)).toBe('×1.81');
    expect(payoutReturn(980_000n, 1_000_000n)).toBe('×0.98');
    expect(payoutReturn(1n, 0n)).toBeNull();
  });
});

describe('the navbar and the account page', () => {
  it('I48: show the balance to the cent, not floored', async () => {
    const { balance } = await import('@/lib/format');
    expect(balance(797_540_000n)).toBe('797.54\u00a0$𝕚');
    // To the nearest cent (#349), so a micro-unit of rounding never reads as a cent lost.
    expect(balance('1234567890')).toBe('1,234.57\u00a0$𝕚');
    expect(balance('1234564999')).toBe('1,234.56\u00a0$𝕚');
  });
});

describe('the stake field', () => {
  it('I48: keeps only digits and one decimal point', () => {
    expect(stakeInput('dd')).toBe('');
    expect(stakeInput('12.5')).toBe('12.5');
    expect(stakeInput('1,2a.5.0')).toBe('12.50');
    expect(stakeInput('-3 $')).toBe('3');
    expect(stakeInput('.5')).toBe('.5');
    fc.assert(fc.property(fc.string(), (s) => /^[0-9]*\.?[0-9]*$/.test(stakeInput(s))));
  });
});
