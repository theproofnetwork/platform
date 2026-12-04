import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReleaseLink } from '@/components/ReleaseLink';
import { REPOSITORY_URL } from '@/lib/links';
import { releaseFrom } from '@/lib/release';

describe('the version shown in the header (#366)', () => {
  it('F-366-V1: exactly on a tag, the tag, linking to the tag', () => {
    expect(releaseFrom('v0.2.0-0-g1a2b3c4')).toEqual({
      label: 'v0.2.0',
      href: `${REPOSITORY_URL}/releases/tag/v0.2.0`,
    });
  });

  it('F-366-V2: after a tag, the tag and how many commits after it, linking to the commit', () => {
    expect(releaseFrom('v0.2.0-14-g1a2b3c4\n')).toEqual({
      label: 'v0.2.0+14',
      href: `${REPOSITORY_URL}/commit/1a2b3c4`,
    });
  });

  it('F-366-V3: uncommitted changes add a star and never claim the tag', () => {
    expect(releaseFrom('v0.2.0-0-g1a2b3c4-dirty')).toEqual({
      label: 'v0.2.0*',
      href: `${REPOSITORY_URL}/commit/1a2b3c4`,
    });
  });

  it('F-366-V4: with no tag v… (a bare commit, other tags, nothing, or text that is not describe output) there is no version, only the link to the repository', () => {
    for (const text of [
      '1a2b3c4d5e6f',
      '1a2b3c4-dirty',
      'lean-v2-8-546-gfa54814a',
      'unknown',
      'fatal: not a git repository',
      '',
      '  ',
      null,
      undefined,
    ]) {
      expect(releaseFrom(text)).toEqual({ label: null, href: REPOSITORY_URL });
    }
  });

  it('F-366-V5: the link shows the mark and the version, the version only in the tooltip on a phone', () => {
    const html = renderToStaticMarkup(createElement(ReleaseLink, { release: releaseFrom('v0.2.0-0-g1a2b3c4') }));
    expect(html).toContain(`href="${REPOSITORY_URL}/releases/tag/v0.2.0"`);
    expect(html).toContain('<svg');
    expect(html).toContain('title="Source on GitHub, version v0.2.0"');
    expect(html).toMatch(/max-sm:hidden[^>]*>v0\.2\.0</);
  });

  it('F-221-V1: the mark leads to GitHub and the version to the changelog', () => {
    const html = renderToStaticMarkup(createElement(ReleaseLink, { release: releaseFrom('v0.2.0-4-g1a2b3c4') }));
    const links = [...html.matchAll(/<a [^>]*>/g)].map((m) => m[0]);
    expect(links).toHaveLength(2);
    // The mark: the commit it is on; the version: what changed in it.
    expect(links[0]).toContain(`href="${REPOSITORY_URL}/commit/1a2b3c4"`);
    expect(links[1]).toContain('href="/changelog"');
    expect(html).toMatch(/<a [^>]*href="\/changelog"[^>]*>v0\.2\.0\+4<\/a>/);
  });

  it('F-221-V2: with no version there is no link to the changelog from the header', () => {
    const html = renderToStaticMarkup(createElement(ReleaseLink, { release: releaseFrom('1a2b3c4') }));
    expect(html).not.toContain('/changelog');
  });

  it('F-366-V6: with no version, the mark alone, linking to the repository', () => {
    const html = renderToStaticMarkup(createElement(ReleaseLink, { release: releaseFrom('1a2b3c4') }));
    expect(html).toContain(`href="${REPOSITORY_URL}"`);
    expect(html).toContain('<svg');
    expect(html).toContain('title="Source on GitHub"');
    expect(html).not.toContain('<span');
  });
});
