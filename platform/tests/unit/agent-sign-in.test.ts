import { describe, expect, it, vi } from 'vitest';
import { agentKeyName, CODE_LENGTH, formatAgentCode, normalizeAgentCode } from '@/server/agent-codes';
import { formatLinkId, networkKey, normalizeLinkCode, normalizeLinkId, sameNetwork } from '@/server/agent-links';
import { agentGuide, agentPrompt } from '@/lib/agent-prompt';

describe('agent codes', () => {
  it('read a code however it is typed: dashes, spaces, case, and O, I, L for 0, 1, 1', () => {
    expect(normalizeAgentCode('7k2m-qx9d-4htb')).toBe('7K2MQX9D4HTB');
    expect(normalizeAgentCode(' 7K2M QX9D 4HTB ')).toBe('7K2MQX9D4HTB');
    expect(normalizeAgentCode('O0IL-0000-0000')).toBe('001100000000');
  });

  it('refuse what cannot be a code', () => {
    expect(normalizeAgentCode('123456')).toBeNull();
    expect(normalizeAgentCode('7K2M-QX9D-4HTBX')).toBeNull();
    // U is not in Crockford's base32.
    expect(normalizeAgentCode('UUUU-UUUU-UUUU')).toBeNull();
  });

  it('show a code in groups of four', () => {
    expect(formatAgentCode('7K2MQX9D4HTB')).toBe('7K2M-QX9D-4HTB');
    expect(CODE_LENGTH).toBe(12);
  });
});

describe('agent link ids', () => {
  it('read an id as linked or typed, and refuse anything else', () => {
    expect(normalizeLinkId('abcd-efgh')).toBe('ABCDEFGH');
    expect(normalizeLinkId('ABCD-EFG')).toBeNull();
    expect(normalizeLinkId('../../x')).toBeNull();
    expect(formatLinkId('ABCDEFGH')).toBe('ABCD-EFGH');
  });
});

describe('agent link codes and networks', () => {
  it('read a code however it is typed', () => {
    expect(normalizeLinkCode('k7q-2mx')).toBe('K7Q2MX');
    expect(normalizeLinkCode('K7Q 2MXX')).toBeNull();
  });

  it('match IPv4 exactly and IPv6 by its /64, never an unknown address', () => {
    expect(networkKey('198.51.100.20')).toBe('198.51.100.20');
    expect(networkKey('::ffff:198.51.100.20')).toBe('198.51.100.20');
    expect(networkKey('2001:db8:0:1::5')).toBe(networkKey('2001:0db8:0000:0001:aaaa:bbbb:cccc:dddd'));
    expect(networkKey('2001:db8:0:2::5')).not.toBe(networkKey('2001:db8:0:1::5'));
    expect(networkKey('nonsense')).toBeNull();
    expect(networkKey(null)).toBeNull();
    expect(sameNetwork({ network: '198.51.100.20' }, '198.51.100.20')).toBe(true);
    expect(sameNetwork({ network: '198.51.100.20' }, '198.51.100.21')).toBe(false);
    expect(sameNetwork({ network: null }, null)).toBe(false);
  });

  it('take an unknown address under next dev to be the one local machine, and nowhere else', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(sameNetwork({ network: 'local' }, null)).toBe(true);
    vi.stubEnv('NODE_ENV', 'production');
    expect(sameNetwork({ network: 'local' }, null)).toBe(false);
    vi.unstubAllEnvs();
  });
});

describe('the agent prompt', () => {
  it('points at the guide and asks to sign in, with the code alone when there is one', () => {
    expect(agentPrompt('https://qedmarket.com')).toBe(
      'Follow https://qedmarket.com/agent.md and sign in or create an account.',
    );
    expect(agentPrompt('https://qedmarket.com', '7K2M-QX9D-4HTB')).toBe(
      'Follow https://qedmarket.com/agent.md and sign in with my code 7K2M-QX9D-4HTB.',
    );
  });
});

describe('agent key names', () => {
  it('name the key after what the agent says it is, cleaned and at most 32 characters', () => {
    expect(agentKeyName('Claude Code')).toBe('Claude Code');
    expect(agentKeyName('  Claude\n\tCode \u202e ')).toBe('Claude Code');
    expect(agentKeyName('x'.repeat(40))).toBe('x'.repeat(32));
    // I48: at most 32 UTF-16 units, as Better Auth counts, and an emoji is never cut in half.
    expect(agentKeyName('🤖'.repeat(40))).toBe('🤖'.repeat(16));
    expect(agentKeyName(`${'x'.repeat(31)}🤖`)).toBe('x'.repeat(31));
  });

  it('fall back to ai-agent when the agent says nothing', () => {
    expect(agentKeyName(undefined)).toBe('ai-agent');
    expect(agentKeyName('')).toBe('ai-agent');
    expect(agentKeyName(' \u200b ')).toBe('ai-agent');
  });
});

describe('the agent guide', () => {
  it('I48: tells agents to send every order with an idempotency key', () => {
    expect(agentGuide('https://example.org')).toMatch(/every order .* new `idempotencyKey`/);
  });
});
