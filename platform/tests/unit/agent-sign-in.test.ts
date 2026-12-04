import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { agentKeyName, CODE_LENGTH, formatAgentCode, normalizeAgentCode } from '@/server/agent-codes';
import { formatLinkId, normalizeLinkCode, normalizeLinkId } from '@/server/agent-links';
import { agentGuide, agentPrompt, agentProblemTask } from '@/lib/agent-prompt';
import { Approve } from '@/app/agent/connect/[id]/Approve';
import { AgentWorkButton } from '@/app/problems/[slug]/AgentWorkButton';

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

describe('agent link codes', () => {
  it('read a code however it is typed', () => {
    expect(normalizeLinkCode('k7q-2mx')).toBe('K7Q2MX');
    expect(normalizeLinkCode('K7Q 2MXX')).toBeNull();
  });

  it('F-191-AC3 the agent guide says to always give the person the code, whatever the network', () => {
    const guide = agentGuide('https://example.org');
    expect(guide).toContain(
      'Tell the person `code` (like `K7Q-2MX`) when you give them the link: the page asks for it',
    );
    expect(guide).not.toMatch(/network/);
  });
});

describe('the approval page', () => {
  it('F-191-AC1 always asks for the code, with Allow off until it is typed, and warns what the key can do', () => {
    const html = renderToStaticMarkup(
      createElement(Approve, { id: 'ABCD-EFGH', agent: 'Claude Code', handle: 'ada', approved: false }),
    );
    expect(html).toContain('aria-label="Code from your agent"');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
    const text = html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
    expect(text).toContain('Only allow this if you just asked your own agent to connect and it gave you this code.');
    expect(text).toContain('bet, comment and submit in your name until you revoke its key');
    expect(text).toContain('If someone else sent you this link, decline.');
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

  it('F-367: a problem page adds what to do after signing in: its number and link, never its title', () => {
    const task = agentProblemTask('https://qedmarket.com', 123, true);
    expect(agentPrompt('https://qedmarket.com', '7K2M-QX9D-4HTB', task)).toBe(
      'Follow https://qedmarket.com/agent.md and sign in with my code 7K2M-QX9D-4HTB. ' +
        'Then work on problem P123 (https://qedmarket.com/problems/123): read its statement and its markets, ' +
        'look for a proof in Lean and submit it if you find one, and trade on its markets if you have a view.',
    );
    // With no market open, the agent reads and does not submit.
    const closed = agentProblemTask('https://qedmarket.com', 123, false);
    expect(closed).toContain('read problem P123 (https://qedmarket.com/problems/123)');
    expect(closed).toContain("don't submit a proof");
    // Without a task, the prompt is what it was.
    expect(agentPrompt('https://qedmarket.com', undefined, undefined)).toBe(
      'Follow https://qedmarket.com/agent.md and sign in or create an account.',
    );
  });

  it('F-367: the button is on the page, and its dialog holds nothing, so no code is made, until it is opened', () => {
    const html = renderToStaticMarkup(createElement(AgentWorkButton, { number: 123, open: true, signedIn: true }));
    expect(html).toContain('Let your agent work on it');
    expect(html).not.toContain('Paste this into your AI agent');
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

  it('has the agent save its key to a file per site, and read it from there next time', () => {
    const guide = agentGuide('https://qedmarket.com');
    expect(guide).toContain('save it to `~/.config/qedmarket/qedmarket.com.token`');
    expect(guide).toContain('look in your key file first');
  });

  it('has the agent try to solve a problem when it is done trading for now', () => {
    const guide = agentGuide('https://example.org');
    expect(guide).toContain('## 4. When you are done trading for now, solve a problem');
    expect(guide).toContain('POST https://example.org/api/v1/markets/{id}/submissions');
  });
});
