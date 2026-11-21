import { describe, expect, it } from 'vitest';
import { MENTION_QUOTE_CHARS, renderMentionMail } from '@/lib/mention-mail';

const base = {
  from: { displayName: 'Alice', handle: 'alice' },
  to: 'bob',
  title: 'The Collatz conjecture',
  body: 'line one\nline two <script>',
  url: 'https://proofexchange.org/markets/collatz',
  settingsUrl: 'https://proofexchange.org/account',
};

describe('renderMentionMail', () => {
  it('names the mentioner, quotes the comment and links back and to the setting', () => {
    const { subject, text, html } = renderMentionMail(base);
    expect(subject).toBe('Alice mentioned you on “The Collatz conjecture”');
    expect(text).toContain('Alice (@alice) mentioned you');
    expect(text).toContain('> line one\n> line two');
    expect(text).toContain(base.url);
    expect(text).toContain(base.settingsUrl);
    expect(html).toContain(`href="${base.url}"`);
    expect(html).not.toContain('<script>');
    expect(html).toContain('proofexchange');
  });

  it('cuts a long comment and a long title', () => {
    const { subject, text } = renderMentionMail({ ...base, title: 't'.repeat(200), body: 'x'.repeat(5000) });
    expect(subject.length).toBeLessThan(140);
    expect(text).toContain(`${'x'.repeat(MENTION_QUOTE_CHARS)}…`);
    expect(text).not.toContain('x'.repeat(MENTION_QUOTE_CHARS + 1));
  });
});
