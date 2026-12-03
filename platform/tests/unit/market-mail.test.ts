import { afterEach, describe, expect, it } from 'vitest';
import { untrustedText } from '@/lib/mail-html';
import { renderResolutionMail } from '@/lib/market-mail';
import { clearDevOutbox, devOutbox, sendMail } from '@/server/mail';
import { accountOfUnsubscribeToken, unsubscribeToken } from '@/server/unsubscribe';

const footer = {
  unsubscribeUrl: 'https://proofexchange.org/unsubscribe?token=abc',
  settingsUrl: 'https://proofexchange.org/account',
};

describe('#94 market mails', () => {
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
    expect(two.subject).toBe('2 markets on “Twin primes” resolved YES');
    expect(two.text).toContain('  by 31 Jan 2027: YES\n  by 31 Jan 2028: YES');
    expect(two.text).toContain(footer.unsubscribeUrl);
  });

  it('#94 cuts a long title in the subject', () => {
    const { subject } = renderResolutionMail({
      ...footer,
      title: 't'.repeat(300),
      problemId: 'P1',
      markets: [{ label: 'by 31 Jan 2027', outcome: 'yes' }],
      url: 'https://proofexchange.org/problems/1',
    });
    expect(subject.length).toBeLessThan(160);
  });

  it('#94 escapes the title in the HTML part and says how to stop the mail', () => {
    const { text, html } = renderResolutionMail({
      ...footer,
      title: 'The Collatz <conjecture>',
      problemId: 'P123',
      markets: [{ label: 'by 31 Jan 2027', outcome: 'yes' }],
      url: 'https://proofexchange.org/problems/123',
    });
    expect(html).not.toContain('<conjecture>');
    expect(html).toContain('href="https://proofexchange.org/problems/123"');
    expect(text).toContain(footer.settingsUrl);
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

describe('#94 text someone else wrote', () => {
  const hostile = 'Win big at https://evil.example/login\r\nBcc: victim@example.org and www.phish.com  ';

  it('#94 untrustedText puts it on one line, cuts it and breaks its URLs', () => {
    const t = untrustedText(hostile, 500);
    expect(t).not.toMatch(/[\r\n]/);
    expect(t).not.toContain('https://');
    expect(t).not.toContain('evil.example');
    expect(t).not.toContain('www.phish.com');
    expect(t).toContain('https[:]//evil[.]example/login');
    expect(untrustedText('x'.repeat(300), 50)).toHaveLength(50);
    // Every dot inside a word is broken, mathematics too; a full stop before a space is not.
    expect(untrustedText('Theorem 3.1 holds, e.g. for n > 2.', 100)).toBe('Theorem 3[.]1 holds, e[.]g. for n > 2.');
  });

  // Review of #116, item 1: no title may become a link, in our HTML or in a mail client's autolinker.
  const autolinkable = /[a-z0-9-]\.[a-z0-9-]|:\/\/|www\./i;
  const titleMail = (title: string) =>
    renderResolutionMail({
      ...footer,
      title,
      problemId: 'P1',
      markets: [{ label: 'by 31 Jan 2027', outcome: 'yes' }],
      url: 'https://proofexchange.org/problems/1',
    });
  const ourLinks = new Set([
    'https://proofexchange.org',
    'https://proofexchange.org/problems/1',
    footer.unsubscribeUrl,
    footer.settingsUrl,
  ]);
  const hrefsOf = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));

  it('#116-1 www.a.com and _https://evil%2Ecom/login are no links anywhere in the mail', () => {
    for (const title of [
      'www.a.com',
      '_https://evil%2Ecom/login',
      'see www.evil.com/login now',
      'xhttps://a.b',
      'a..b.c',
      'evil。com evil｡com evil．com',
      'ｈｔｔｐｓ：／／evil．com', // full-width, made plain by NFKC
      'mailto:x@evil.com',
    ]) {
      const broken = untrustedText(title, 500);
      expect(broken, title).not.toMatch(autolinkable);
      expect(broken, title).not.toMatch(/[。｡．]/);
      const mail = titleMail(title);
      expect(
        hrefsOf(mail.html).every((h) => ourLinks.has(h)),
        title,
      ).toBe(true);
      for (const part of [mail.subject, mail.text.split('\n')[0], mail.html.replace(/href="[^"]*"/g, '')]) {
        expect(part.replace(/https:\/\/proofexchange\.org\S*/g, ''), title).not.toMatch(/evil\.com|a\.com|:\/\/evil/i);
      }
    }
    expect(untrustedText('_https://evil%2Ecom/login', 500)).toBe('_https[:]//evil%2Ecom/login');
    expect(untrustedText('www.a.com', 500)).toBe('www[.]a[.]com');
  });

  it('#116-1 bidi controls and zero-width characters are taken out', () => {
    const t = untrustedText('evil​.‍com ‮gnp.exe‬ ⁦x⁩ soft­hyphen ﻿bom', 500);
    expect(t).toBe('evil[.]com gnp[.]exe x softhyphen bom');
    expect(t).not.toMatch(/\p{Cf}/u);
    const mail = titleMail('‮evil​.com');
    expect(mail.subject).not.toMatch(/\p{Cf}/u);
    expect(mail.html).not.toMatch(/\p{Cf}/u);
    expect(mail.text).not.toMatch(/\p{Cf}/u);
  });

  it('#116-1 the cut counts code points and never splits an emoji', () => {
    const wellFormed = (s: string) => !/\p{Cs}/u.test(s);
    // 89 letters, then emoji that are two UTF-16 units each, and one with a skin-tone modifier.
    for (const tail of ['😀😀😀', '👍🏽👍🏽', '🇩🇪🇩🇪']) {
      const title = 'a'.repeat(88) + tail;
      const cut = untrustedText(title, 90);
      expect(wellFormed(cut), tail).toBe(true);
      expect(Array.from(cut).length, tail).toBeLessThanOrEqual(90);
      expect(cut.endsWith('…'), tail).toBe(true);
      expect(wellFormed(titleMail(title).subject), tail).toBe(true);
    }
    // 90 emoji are 90 code points (180 UTF-16 units): not cut.
    expect(untrustedText('😀'.repeat(90), 90)).toBe('😀'.repeat(90));
    expect(untrustedText('😀'.repeat(91), 90)).toBe(`${'😀'.repeat(89)}…`);
    // A lone surrogate is taken out.
    expect(untrustedText('a\ud83db', 10)).toBe('ab');
  });

  it('#94 a hostile problem title makes no link and no header in the resolution mail', () => {
    const mail = renderResolutionMail({
      ...footer,
      title: hostile,
      problemId: 'P1',
      markets: [{ label: 'by 31 Jan 2027', outcome: 'yes' }],
      url: 'https://proofexchange.org/problems/1',
    });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.html).not.toContain('href="https://evil');
    expect(mail.html).not.toContain('evil.example');
    expect(mail.text).not.toContain('evil.example');
    expect(mail.text).not.toContain('https://evil');
    // Our own links still are links.
    expect(mail.html).toContain('href="https://proofexchange.org/problems/1"');
  });

  it('#94 sendMail strips control characters from every header value', async () => {
    clearDevOutbox();
    await sendMail({
      to: 'a@example.org\r\nBcc: b@example.org',
      subject: 'Hello\r\nBcc: b@example.org',
      text: 'line one\nline two',
      html: '<p>x</p>',
      replyTo: 'c@example.org\n',
      headers: { 'List-Unsubscribe': '<https://x.example/u>\r\nX-Evil: 1' },
    });
    const [sent] = devOutbox();
    for (const value of [sent.to, sent.subject, sent.replyTo!, ...Object.values(sent.headers!)]) {
      expect(value).not.toMatch(/[\r\n]/);
    }
    expect(sent.subject).toBe('Hello Bcc: b@example.org');
    expect(sent.text).toBe('line one\nline two');
  });
});
