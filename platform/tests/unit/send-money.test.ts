import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  recipientQuery,
  RECIPIENT_QUERY_MAX,
  sendableOf,
  TRANSFER_MIN_MICRO,
  TRANSFERS_ENABLED,
  transferAmount,
} from '@/lib/transfer-limits';
import { agentGuide } from '@/lib/agent-prompt';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }));
const { SendMoney } = await import('@/components/SendMoney');

const SENDABLE = 25_000_000n; // 25 $

describe('the send form (issue #70)', () => {
  it('I70: can send only earned money: the balance less the grants, never below 0', () => {
    const grant = 1_000_000_000n;
    expect(sendableOf(grant, grant)).toBe(0n); // a fresh account
    expect(sendableOf(grant - 300_000_000n, grant)).toBe(0n); // spent some, earned nothing
    expect(sendableOf(grant + 200_000_000n, grant)).toBe(200_000_000n); // made 200
    expect(sendableOf(5_000_000n, 0n)).toBe(5_000_000n); // never granted: received or earned it all
  });

  it('I70: reads the amount, and says what is wrong with it: unreadable, under 0.01, more than can be sent', () => {
    expect(transferAmount('', SENDABLE)).toEqual({ micro: null, problem: null });
    expect(transferAmount('12.5', SENDABLE)).toEqual({ micro: 12_500_000n, problem: null });
    expect(transferAmount('0.01', SENDABLE)).toEqual({ micro: TRANSFER_MIN_MICRO, problem: null });
    expect(transferAmount('25', SENDABLE).problem).toBeNull();
    expect(transferAmount('0.009', SENDABLE).problem).toMatch(/^At least 0\.01\s\$𝕚/);
    expect(transferAmount('0', SENDABLE).problem).toMatch(/^At least 0\.01\s\$𝕚/);
    expect(transferAmount('25.000001', SENDABLE).problem).toMatch(/^You can send up to 25\.00\s\$𝕚/);
    expect(transferAmount('1,5', SENDABLE).problem).toBe('Use a dot for decimals, e.g. 1.5.');
    expect(transferAmount('ten', SENDABLE).micro).toBeNull();
  });

  it('I70: searches for a recipient by what was typed, without a leading @, at most 30 characters', () => {
    expect(recipientQuery('  @ada ')).toBe('ada');
    expect(recipientQuery('Ada Lovelace')).toBe('Ada Lovelace');
    expect(recipientQuery('@@')).toBeNull();
    expect(recipientQuery('   ')).toBeNull();
    expect(recipientQuery('x'.repeat(40))).toHaveLength(RECIPIENT_QUERY_MAX);
  });

  it('I70: on a profile, sends to that trader; on the portfolio, asks whom to send to first', () => {
    const onProfile = renderToStaticMarkup(createElement(SendMoney, { to: 'bob', sendableMicro: '25000000' }));
    expect(onProfile).toContain('Send $𝕚 to @bob');
    expect(onProfile).toContain('You can send up to');
    expect(onProfile).toContain('25.00');
    expect(onProfile).not.toContain('a handle or a name');

    const onPortfolio = renderToStaticMarkup(createElement(SendMoney, { self: 'alice', sendableMicro: '25000000' }));
    expect(onPortfolio).toContain('>To<');
    expect(onPortfolio).toContain('placeholder="a handle or a name"');
    expect(onPortfolio).toContain('Note for them (optional)');
    // Nothing to send yet: the button that opens the confirmation is disabled.
    expect(onPortfolio).toMatch(/<button[^>]*disabled=""[^>]*>Send<\/button>/);
  });
});

describe('transfers are paused (issue #285)', () => {
  it('I285: ships off, and the agent guide says so instead of offering to send', () => {
    expect(TRANSFERS_ENABLED).toBe(false);
    const guide = agentGuide('https://qedmarket.test');
    expect(guide).toContain('Transfers to other traders are paused');
    expect(guide).toContain('403 transfers_paused');
    expect(guide).not.toContain('Never send their money to anyone');
  });
});
