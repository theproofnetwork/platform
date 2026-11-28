import { afterEach, describe, expect, it } from 'vitest';
import { renderResolutionMail, renderSubmissionMail } from '@/lib/market-mail';
import { accountOfUnsubscribeToken, unsubscribeToken } from '@/server/unsubscribe';

const footer = {
  unsubscribeUrl: 'https://proofexchange.org/unsubscribe?token=abc',
  settingsUrl: 'https://proofexchange.org/account',
};

describe('#94 market mails', () => {
  it('#94 the submission mail names the submitter, links the submission and says how to stop it', () => {
    const { subject, text, html } = renderSubmissionMail({
      ...footer,
      title: 'The Collatz <conjecture>',
      problemId: 'P123',
      by: { displayName: 'Ada', handle: 'ada' },
      url: 'https://proofexchange.org/submissions/s1',
    });
    expect(subject).toBe('A proof was submitted on “The Collatz <conjecture>”');
    expect(text).toContain('Ada (@ada) submitted a proof of P123');
    expect(text).toContain('https://proofexchange.org/submissions/s1');
    expect(text).toContain(footer.unsubscribeUrl);
    expect(text).toContain(footer.settingsUrl);
    expect(html).toContain('href="https://proofexchange.org/submissions/s1"');
    expect(html).not.toContain('<conjecture>');
  });

  it('#94 the resolution mail lists every market that resolved, in one mail', () => {
    const one = renderResolutionMail({
      ...footer,
      title: 'Twin primes',
      problemId: 'P101',
      markets: [{ label: 'by 31 Jan 2027', outcome: 'no' }],
      url: 'https://proofexchange.org/problems/101',
    });
    expect(one.subject).toBe('“Twin primes” by 31 Jan 2027 resolved NO');
    const two = renderResolutionMail({
      ...footer,
      title: 'Twin primes',
      problemId: 'P101',
      markets: [
        { label: 'by 31 Jan 2027', outcome: 'yes' },
        { label: 'by 31 Jan 2028', outcome: 'yes' },
      ],
      url: 'https://proofexchange.org/problems/101',
    });
    expect(two.subject).toBe('2 markets on “Twin primes” resolved');
    expect(two.text).toContain('  by 31 Jan 2027: YES\n  by 31 Jan 2028: YES');
    expect(two.text).toContain(footer.unsubscribeUrl);
  });

  it('#94 cuts a long title in the subject', () => {
    const { subject } = renderSubmissionMail({
      ...footer,
      title: 't'.repeat(300),
      problemId: 'P1',
      by: { displayName: 'Ada', handle: 'ada' },
      url: 'https://proofexchange.org/submissions/s1',
    });
    expect(subject.length).toBeLessThan(140);
  });
});

describe('#94 unsubscribe tokens', () => {
  const id = '0b5c2a52-34a8-4c47-9a4c-6c1c7b8e9f10';
  const other = '7d0e9d1e-1111-4a2b-8c3d-000000000001';
  const secret = process.env.BETTER_AUTH_SECRET;
  afterEach(() => {
    process.env.BETTER_AUTH_SECRET = secret;
  });

  it('#94 a token names its account and nothing else', async () => {
    const token = await unsubscribeToken(id);
    expect(token.startsWith(`${id}.`)).toBe(true);
    expect(await accountOfUnsubscribeToken(token)).toBe(id);
    expect(await unsubscribeToken(id)).toBe(token);
    expect(await accountOfUnsubscribeToken(`${other}${token.slice(id.length)}`)).toBeNull();
  });

  it('#94 a token made with another secret is refused', async () => {
    process.env.BETTER_AUTH_SECRET = 'another-secret-another-secret-0000000';
    const forged = await unsubscribeToken(id);
    process.env.BETTER_AUTH_SECRET = secret;
    expect(await accountOfUnsubscribeToken(forged)).toBeNull();
  });

  it('#94 malformed tokens are refused', async () => {
    for (const t of ['', '.', id, `${id}.`, 'x.y', `${id}.${'A'.repeat(43)}`, `${id}.${'A'.repeat(200)}`]) {
      expect(await accountOfUnsubscribeToken(t)).toBeNull();
    }
  });
});
