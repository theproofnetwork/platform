import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProfileLinksForm } from '@/app/account/ProfileLinksForm';
import { ProfileLinks, type ShownLink } from '@/app/u/[handle]/ProfileLinks';
import { LINK_KINDS } from '@/lib/profile-links';

const link = (kind: ShownLink['kind'], value: string, url: string, verifiedAt: ShownLink['verifiedAt'] = null) => ({
  kind,
  value,
  url,
  verifiedAt,
});

const LINKS: ShownLink[] = [
  link('github', 'octocat', 'https://github.com/octocat'),
  link('mastodon', 'alice@mastodon.social', 'https://mastodon.social/@alice'),
  link('website', 'https://example.org/me', 'https://example.org/me'),
];

describe('F-371: the profile’s row of links', () => {
  it('F-371-AC13: shows nothing at all for a person with no links', () => {
    expect(renderToStaticMarkup(createElement(ProfileLinks, { links: [] }))).toBe('');
  });

  it('F-371-AC14: each link opens in a new tab with rel nofollow ugc noopener noreferrer', () => {
    const html = renderToStaticMarkup(createElement(ProfileLinks, { links: LINKS }));
    const anchors = [...html.matchAll(/<a [^>]*>/g)].map((m) => m[0]);
    expect(anchors).toHaveLength(3);
    for (const a of anchors) {
      expect(a).toContain('target="_blank"');
      expect(a).toContain('rel="nofollow ugc noopener noreferrer"');
    }
    expect(anchors[0]).toContain('href="https://github.com/octocat"');
    expect(anchors[1]).toContain('href="https://mastodon.social/@alice"');
    expect(anchors[2]).toContain('href="https://example.org/me"');
  });

  it('F-371-AC15: says "not verified", on every link and once in print', () => {
    const html = renderToStaticMarkup(createElement(ProfileLinks, { links: LINKS }));
    expect([...html.matchAll(/title="[^"]*\(not verified\)"/g)]).toHaveLength(3);
    expect(html).toContain('>not verified</li>');
    expect(html).toContain('GitHub');
    expect(html).toContain('@alice@mastodon.social');
    expect(html).toContain('example.org/me');
  });

  it('F-371-AC16: a link with a verification time says so, and the row stops saying "not verified"', () => {
    const html = renderToStaticMarkup(
      createElement(ProfileLinks, {
        links: [link('github', 'octocat', 'https://github.com/octocat', '2026-12-01T10:00:00.000Z')],
      }),
    );
    expect(html).toContain('(verified)');
    expect(html).not.toContain('not verified');
  });

  it('F-371-AC17: an address that is not a plain https one is text, not a link, and what is typed is text', () => {
    const html = renderToStaticMarkup(
      createElement(ProfileLinks, {
        links: [
          link('website', 'x', 'javascript:alert(1)'),
          link('github', '<img src=x onerror=alert(1)>', 'https://github.com/a"onmouseover="alert(1)'),
        ],
      }),
    );
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('"onmouseover=');
    expect((html.match(/<a /g) ?? []).length).toBe(0);
  });
});

describe('F-371: the settings form', () => {
  const html = renderToStaticMarkup(
    createElement(ProfileLinksForm, { initial: [{ kind: 'github', value: 'octocat' }] }),
  );

  it('F-371-AC18: has a field for each site, filled with what is saved, and says the links are public and not verified', () => {
    for (const kind of LINK_KINDS) expect(html).toContain(`name="${kind}"`);
    expect(html).toContain('value="octocat"');
    expect(html).toContain('public');
    expect(html).toContain('not verified');
    expect(html).toContain('Save links');
  });

  it('F-371-AC19: limits each field’s length and turns off guessing what is typed', () => {
    expect(html).toContain('maxLength="40"');
    expect(html).toContain('maxLength="201"');
    expect(html).toContain('autoCapitalize="none"');
    expect(html).toContain('spellCheck="false"');
  });
});
