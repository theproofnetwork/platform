import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { recipientQuery, RECIPIENT_QUERY_MAX, TRANSFER_MIN_MICRO, transferAmount } from '@/lib/transfer-limits';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }));
const { SendMoney } = await import('@/components/SendMoney');

const BALANCE = 25_000_000n; // 25 $

describe('the send form (issue #70)', () => {
  it('I70: reads the amount, and says what is wrong with it: unreadable, under 0.01, more than the balance', () => {
    expect(transferAmount('', BALANCE)).toEqual({ micro: null, problem: null });
    expect(transferAmount('12.5', BALANCE)).toEqual({ micro: 12_500_000n, problem: null });
    expect(transferAmount('0.01', BALANCE)).toEqual({ micro: TRANSFER_MIN_MICRO, problem: null });
    expect(transferAmount('25', BALANCE).problem).toBeNull();
    expect(transferAmount('0.009', BALANCE).problem).toMatch(/^At least 0\.01/);
    expect(transferAmount('0', BALANCE).problem).toMatch(/^At least 0\.01/);
    expect(transferAmount('25.000001', BALANCE).problem).toMatch(/^You have 25\.00/);
    expect(transferAmount('1,5', BALANCE).problem).toBe('Use a dot for decimals, e.g. 1.5.');
    expect(transferAmount('ten', BALANCE).micro).toBeNull();
  });

  it('I70: searches for a recipient by what was typed, without a leading @, at most 30 characters', () => {
    expect(recipientQuery('  @ada ')).toBe('ada');
    expect(recipientQuery('Ada Lovelace')).toBe('Ada Lovelace');
    expect(recipientQuery('@@')).toBeNull();
    expect(recipientQuery('   ')).toBeNull();
    expect(recipientQuery('x'.repeat(40))).toHaveLength(RECIPIENT_QUERY_MAX);
  });

  it('I70: on a profile, sends to that trader; on the portfolio, asks whom to send to first', () => {
    const onProfile = renderToStaticMarkup(createElement(SendMoney, { to: 'bob', balanceMicro: '25000000' }));
    expect(onProfile).toContain('Send \\$ to @bob');
    expect(onProfile).toContain('25.00');
    expect(onProfile).not.toContain('a handle or a name');

    const onPortfolio = renderToStaticMarkup(createElement(SendMoney, { self: 'alice', balanceMicro: '25000000' }));
    expect(onPortfolio).toContain('>To<');
    expect(onPortfolio).toContain('placeholder="a handle or a name"');
    expect(onPortfolio).toContain('Note for them (optional)');
    // Nothing to send yet: the button that opens the confirmation is disabled.
    expect(onPortfolio).toMatch(/<button[^>]*disabled=""[^>]*>Send<\/button>/);
  });
});
