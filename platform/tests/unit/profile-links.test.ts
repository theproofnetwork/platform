import { describe, expect, it } from 'vitest';
import {
  isBlankLink,
  isLinkKind,
  LINK_KINDS,
  LINK_SITES,
  orcidCheckDigit,
  parseProfileLink,
  profileLinkText,
  profileLinkUrl,
  type LinkKind,
} from '@/lib/profile-links';

/** What `parseProfileLink` stores and links to, or `null` when it refuses. */
function ok(kind: LinkKind, input: string) {
  const r = parseProfileLink(kind, input);
  return r.ok ? { value: r.value, url: r.url } : null;
}

describe('F-371: a handle makes the link, and the link is always to that site', () => {
  it('GitHub: a user name, with the letters it was typed in', () => {
    expect(ok('github', 'octocat')).toEqual({ value: 'octocat', url: 'https://github.com/octocat' });
    expect(ok('github', '  Octo-Cat  ')).toEqual({ value: 'Octo-Cat', url: 'https://github.com/Octo-Cat' });
    expect(ok('github', '@octocat')?.value).toBe('octocat');
    expect(ok('github', 'a')?.value).toBe('a');
    expect(ok('github', 'a'.repeat(39))).not.toBeNull();
  });

  it('GitHub: refuses what is not a user name', () => {
    for (const bad of [
      '',
      'a'.repeat(40),
      '-octocat',
      'octocat-',
      'octo--cat',
      'octo_cat',
      'octo.cat',
      'octo cat',
      'github.com/octocat',
      'https://github.com/octocat',
      'octocat/repo',
      '@@octocat',
      'ünicode',
    ]) {
      expect(ok('github', bad), bad).toBeNull();
    }
  });

  it('ORCID: four groups of four digits, the last character checked, X in capitals', () => {
    expect(ok('orcid', '0000-0002-1825-0097')).toEqual({
      value: '0000-0002-1825-0097',
      url: 'https://orcid.org/0000-0002-1825-0097',
    });
    // Ends in X: a check value of 10.
    expect(ok('orcid', '0000-0002-1694-233x')?.value).toBe('0000-0002-1694-233X');
    expect(ok('orcid', '0000-0002-1694-233X')).not.toBeNull();
    expect(orcidCheckDigit('000000021825009')).toBe('7');
    expect(orcidCheckDigit('000000021694233')).toBe('X');
  });

  it('ORCID: refuses a wrong check digit, a missing hyphen and an address', () => {
    for (const bad of [
      '0000-0002-1825-0098',
      '0000000218250097',
      '0000-0002-1825-009',
      '0000-0002-1825-00977',
      '0000-0002-1825-009Y',
      'orcid.org/0000-0002-1825-0097',
      'https://orcid.org/0000-0002-1825-0097',
      '0000 0002 1825 0097',
      '００００-０００２-１８２５-００９７',
    ]) {
      expect(ok('orcid', bad), bad).toBeNull();
    }
  });

  it('X: a user name of at most 15 letters, digits and underscores, without the @', () => {
    expect(ok('x', 'jack')).toEqual({ value: 'jack', url: 'https://x.com/jack' });
    expect(ok('x', '@Jack_1')?.value).toBe('Jack_1');
    expect(ok('x', 'a'.repeat(15))).not.toBeNull();
    for (const bad of ['a'.repeat(16), 'ja-ck', 'ja ck', 'x.com/jack', 'https://x.com/jack', 'jack?ref=1', '']) {
      expect(ok('x', bad), bad).toBeNull();
    }
  });

  it('Bluesky: a handle is a domain name, kept in lower case', () => {
    expect(ok('bluesky', 'Alice.Bsky.Social')).toEqual({
      value: 'alice.bsky.social',
      url: 'https://bsky.app/profile/alice.bsky.social',
    });
    expect(ok('bluesky', '@alice.example.org')?.value).toBe('alice.example.org');
    for (const bad of [
      'alice',
      'alice.',
      '.alice.social',
      'a..b.social',
      '-a.social',
      'a-.social',
      'alice.local',
      'alice.internal',
      'alice.localhost',
      'alice.123',
      '127.0.0.1',
      'https://bsky.app/profile/alice.bsky.social',
      'alice.bsky.social/',
      'alice.bsky.social:8080',
      'bücher.de',
      `${'a'.repeat(64)}.social`,
      `${'a.'.repeat(130)}com`,
    ]) {
      expect(ok('bluesky', bad), bad).toBeNull();
    }
  });

  it('Mastodon: name@server, the server in lower case, the name as typed', () => {
    expect(ok('mastodon', 'Alice@Mastodon.Social')).toEqual({
      value: 'Alice@mastodon.social',
      url: 'https://mastodon.social/@Alice',
    });
    expect(ok('mastodon', '@alice@fosstodon.org')?.value).toBe('alice@fosstodon.org');
    expect(ok('mastodon', 'a.b-c_d@social.example.org')).not.toBeNull();
    for (const bad of [
      'alice',
      'alice@',
      '@mastodon.social',
      'alice@@mastodon.social',
      'alice@mastodon.social@evil.com',
      'alice@localhost',
      'alice@127.0.0.1',
      'alice@[::1]',
      'alice@mastodon.social:443',
      'alice@mastodon.social/path',
      'alice@mastodon.social?x=1',
      'alice@evil.com#@mastodon.social',
      'alice/../x@mastodon.social',
      '.alice@mastodon.social',
      'alice.@mastodon.social',
      'https://mastodon.social/@alice',
      'a'.repeat(65) + '@mastodon.social',
    ]) {
      expect(ok('mastodon', bad), bad).toBeNull();
    }
  });

  it('LinkedIn: the end of the profile address, 3 to 100 letters, digits and hyphens', () => {
    expect(ok('linkedin', 'alice-example-1a2b3c')).toEqual({
      value: 'alice-example-1a2b3c',
      url: 'https://www.linkedin.com/in/alice-example-1a2b3c',
    });
    for (const bad of [
      'ab',
      'a'.repeat(101),
      '-alice',
      'alice-',
      'in/alice',
      'linkedin.com/in/alice',
      'https://www.linkedin.com/in/alice',
      'alice?x=1',
      'alice%20bob',
    ]) {
      expect(ok('linkedin', bad), bad).toBeNull();
    }
  });

  it('website: a full https:// address, normalised, on a public host', () => {
    expect(ok('website', 'https://example.org')).toEqual({
      value: 'https://example.org/',
      url: 'https://example.org/',
    });
    expect(ok('website', ' HTTPS://Example.ORG/Some/Path?q=1#frag ')?.value).toBe('https://example.org/Some/Path?q=1');
    expect(ok('website', 'https://example.org:443/')?.value).toBe('https://example.org/');
    expect(ok('website', 'https://sub.example.co.uk/~me/')?.value).toBe('https://sub.example.co.uk/~me/');
    // A Unicode host is stored as its ASCII form, so the page never shows a look-alike.
    expect(ok('website', 'https://bücher.de')?.value).toBe('https://xn--bcher-kva.de/');
    expect(ok('website', 'https://\u0430pple.com')?.value).toBe('https://xn--pple-43d.com/');
    // Characters that could break out of an attribute are escaped by the address parser.
    expect(ok('website', 'https://example.org/"><script>')?.value).toBe('https://example.org/%22%3E%3Cscript%3E');
    expect(ok('website', 'https://example.org/a'.padEnd(200, 'b'))).not.toBeNull();
  });

  it('website: refuses any other scheme, and an address that is not plainly a public site', () => {
    for (const bad of [
      '',
      'example.org',
      'www.example.org',
      '//example.org',
      'http://example.org',
      'ftp://example.org',
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'javascript://example.org/%0aalert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'mailto:a@example.org',
      'https:example.org',
      'https:/example.org',
      'https:///example.org',
      'https:\\\\example.org',
      'https://example.org\\@evil.com',
      'https://good.com@evil.com',
      'https://user:pass@example.org',
      'https://example.org:8443/',
      'https://example.org:80/',
      'https://localhost/',
      'https://intranet/',
      'https://printer.local/',
      'https://foo.internal/',
      'https://127.0.0.1/',
      'https://2130706433/',
      'https://0x7f.1/',
      'https://0177.0.0.1/',
      'https://[::1]/',
      'https://[::ffff:127.0.0.1]/',
      'https://169.254.169.254/latest/meta-data/',
      'https://example.org./',
      'https://exa mple.org/',
      'https://-example.org/',
      'https://exa_mple.org/',
      'https://' + 'a'.repeat(64) + '.org/',
      'https://example.org/' + 'a'.repeat(200),
    ]) {
      expect(ok('website', bad), bad).toBeNull();
    }
  });
});

describe('F-371: hostile input', () => {
  const HOSTILE = [
    // Control characters and line breaks: the address parser would drop a tab or newline and accept the rest.
    'octo\tcat',
    'octo\ncat',
    'octo\rcat',
    'octocat\u0000',
    'oct\u0000ocat',
    'octocat\u007f',
    'octo\u0085cat',
    // Bidirectional marks and other invisible format characters.
    '\u202etacotco',
    'octo\u202ecat',
    'octo\u202dcat',
    'octo\u2066cat\u2069',
    'octo\u200ecat',
    'octo\u200fcat',
    'octo\u061ccat',
    'octo\u200bcat',
    'octo\u200dcat',
    'octo\u00adcat',
    'octo\ufeffcat',
    // Separators and private use.
    'octo\u2028cat',
    'octo\u2029cat',
    'octo\u00a0cat',
    'octo\u3000cat',
    'octo\ue000cat',
    'octo\uD800cat',
  ];

  it('no control, bidi, zero-width or separator character gets into any site', () => {
    for (const kind of LINK_KINDS) {
      for (const bad of HOSTILE) {
        expect(ok(kind, bad), `${kind}: ${JSON.stringify(bad)}`).toBeNull();
        expect(ok(kind, `https://example.org/${bad}`), `${kind}: ${JSON.stringify(bad)}`).toBeNull();
      }
    }
  });

  it('hidden characters at the ends are not trimmed away but refused, unless they are plain whitespace', () => {
    expect(ok('github', '\u200boctocat')).toBeNull();
    expect(ok('github', 'octocat\u202e')).toBeNull();
    expect(ok('github', '\u00a0octocat\u3000')?.value).toBe('octocat');
    expect(ok('website', '\n\thttps://example.org\r\n')?.value).toBe('https://example.org/');
    expect(ok('website', 'https://exam\nple.org')).toBeNull();
    expect(ok('website', 'https://exam\tple.org')).toBeNull();
    expect(ok('website', 'ht\ttps://example.org')).toBeNull();
    expect(ok('website', 'https://example.org\u202e/gpj.exe')).toBeNull();
    expect(ok('website', 'https://example\u2024org/')).toBeNull();
    expect(ok('website', 'https://example\uff0eorg/')).not.toBeNull();
  });

  it('no schemes where a handle belongs, and no other characters that make an address', () => {
    const SCHEMES = [
      'javascript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD4=',
      'https://evil.example/',
      '//evil.example/',
      'octocat?x=1',
      'octocat#x',
      'octocat/../admin',
      'octocat%2F..%2Fadmin',
      '"><script>alert(1)</script>',
      "'onmouseover='alert(1)",
      '<img src=x onerror=alert(1)>',
      '`id`',
      '$(id)',
      '${7*7}',
      "'; drop table accounts; --",
    ];
    for (const kind of LINK_KINDS.filter((k) => k !== 'website')) {
      for (const bad of SCHEMES) expect(ok(kind, bad), `${kind}: ${bad}`).toBeNull();
    }
    for (const bad of SCHEMES.filter((s) => !s.startsWith('https://'))) expect(ok('website', bad), bad).toBeNull();
  });

  it('whatever is accepted is plain ASCII with no character that could leave an attribute or a path', () => {
    const inputs = [
      'octocat',
      '@a.b-c_d@Social.Example.ORG',
      'HTTPS://Example.org/p?q=%22&r=<>#h',
      'https://bücher.de/ü?ü=ü',
      'https://example.org/"\'`<>{}|^',
    ];
    for (const kind of LINK_KINDS) {
      for (const input of inputs) {
        const r = parseProfileLink(kind, input);
        if (!r.ok) continue;
        for (const text of [r.value, r.url]) {
          expect(text).toMatch(/^[\x21-\x7e]+$/);
          expect(text).not.toMatch(/["<>`\s\\]/);
        }
        expect(r.url).toMatch(/^https:\/\/[a-z0-9.-]+\//);
      }
    }
  });

  it('every address built from a handle is on the one host of its site', () => {
    const hosts: Record<string, string> = {
      github: 'github.com',
      orcid: 'orcid.org',
      x: 'x.com',
      bluesky: 'bsky.app',
      linkedin: 'www.linkedin.com',
    };
    const samples: Record<string, string> = {
      github: 'octocat',
      orcid: '0000-0002-1825-0097',
      x: 'jack',
      bluesky: 'alice.bsky.social',
      linkedin: 'alice-example',
    };
    for (const [kind, host] of Object.entries(hosts)) {
      const r = parseProfileLink(kind as LinkKind, samples[kind]);
      expect(r.ok && new URL(r.url).host).toBe(host);
    }
    const m = parseProfileLink('mastodon', 'alice@Mastodon.Social');
    expect(m.ok && new URL(m.url).host).toBe('mastodon.social');
  });

  it('a long text is refused without a pattern running on it', () => {
    const long = 'a'.repeat(200_000);
    for (const kind of LINK_KINDS) {
      const started = Date.now();
      expect(ok(kind, long)).toBeNull();
      expect(ok(kind, `${long}-${long}`)).toBeNull();
      expect(ok(kind, `https://example.org/${long}`)).toBeNull();
      expect(Date.now() - started).toBeLessThan(250);
    }
    expect(ok('website', `https://${'a.'.repeat(100_000)}org`)).toBeNull();
  });

  it('every refusal is a sentence that names the site', () => {
    for (const kind of LINK_KINDS) {
      const r = parseProfileLink(kind, '\u202e');
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.problem.startsWith(`${LINK_SITES[kind].label}: `)).toBe(true);
    }
  });

  it('what is refused for being too long is refused at the length the field says', () => {
    for (const kind of LINK_KINDS) {
      const r = parseProfileLink(kind, 'a'.repeat(LINK_SITES[kind].maxLength + 2));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.problem).toContain(`${LINK_SITES[kind].maxLength}`);
    }
  });

  it('a value that already passed passes again, unchanged', () => {
    const samples: [LinkKind, string][] = [
      ['github', 'Octo-Cat'],
      ['orcid', '0000-0002-1694-233x'],
      ['x', '@Jack_1'],
      ['bluesky', '@Alice.Bsky.Social'],
      ['mastodon', '@Alice@Mastodon.Social'],
      ['linkedin', 'alice-example-1a2b3c'],
      ['website', 'HTTPS://Example.ORG/a b'.replace(' ', '%20')],
    ];
    for (const [kind, input] of samples) {
      const first = parseProfileLink(kind, input);
      expect(first.ok, `${kind}: ${input}`).toBe(true);
      if (!first.ok) continue;
      expect(parseProfileLink(kind, first.value)).toEqual(first);
      expect(profileLinkUrl(kind, first.value)).toBe(first.url);
    }
  });
});

describe('F-371: links already stored', () => {
  it('give no address when the stored value is not one that would be accepted now', () => {
    expect(profileLinkUrl('github', 'octocat')).toBe('https://github.com/octocat');
    expect(profileLinkUrl('github', 'javascript:alert(1)')).toBeNull();
    expect(profileLinkUrl('website', 'javascript:alert(1)')).toBeNull();
    expect(profileLinkUrl('website', 'http://example.org/')).toBeNull();
    expect(profileLinkUrl('mastodon', 'alice')).toBeNull();
  });

  it('say what a link shows as its text', () => {
    expect(profileLinkText('github', 'octocat')).toBe('octocat');
    expect(profileLinkText('x', 'jack')).toBe('@jack');
    expect(profileLinkText('bluesky', 'alice.bsky.social')).toBe('@alice.bsky.social');
    expect(profileLinkText('mastodon', 'alice@mastodon.social')).toBe('@alice@mastodon.social');
    expect(profileLinkText('website', 'https://example.org/')).toBe('example.org');
    expect(profileLinkText('website', 'https://example.org/a/b?c=1')).toBe('example.org/a/b?c=1');
  });

  it('know the kinds, and which field is empty', () => {
    expect(LINK_KINDS).toEqual(['github', 'orcid', 'x', 'bluesky', 'mastodon', 'linkedin', 'website']);
    expect(isLinkKind('github')).toBe(true);
    expect(isLinkKind('facebook')).toBe(false);
    expect(isLinkKind('__proto__')).toBe(false);
    expect(isBlankLink('')).toBe(true);
    expect(isBlankLink('  \n')).toBe(true);
    expect(isBlankLink(null)).toBe(true);
    expect(isBlankLink(undefined)).toBe(true);
    expect(isBlankLink('a')).toBe(false);
  });
});
