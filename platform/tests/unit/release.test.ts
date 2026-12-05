import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReleaseLink } from '@/components/ReleaseLink';
import { releaseLabelFrom } from '@/lib/release';

describe('the version shown in the header (#366)', () => {
  it('shows the tag on a tagged commit', () => {
    expect(releaseLabelFrom('v0.2.0-0-g1a2b3c4')).toBe('v0.2.0');
  });

  it('shows the tag and number of commits since it', () => {
    expect(releaseLabelFrom('v0.2.0-14-g1a2b3c4\n')).toBe('v0.2.0+14');
  });

  it('adds a star for uncommitted changes', () => {
    expect(releaseLabelFrom('v0.2.0-0-g1a2b3c4-dirty')).toBe('v0.2.0*');
    expect(releaseLabelFrom('v0.2.0-14-g1a2b3c4-dirty')).toBe('v0.2.0+14*');
  });

  it('has no label without a release tag in the describe output', () => {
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
      expect(releaseLabelFrom(text)).toBeNull();
    }
  });

  it('renders only the changelog link when the version is known', () => {
    const html = renderToStaticMarkup(createElement(ReleaseLink, { label: releaseLabelFrom('v0.2.0-4-g1a2b3c4') }));
    const links = [...html.matchAll(/<a [^>]*>/g)].map((match) => match[0]);
    expect(links).toHaveLength(1);
    expect(links[0]).toContain('href="/changelog"');
    expect(html).toMatch(/max-sm:hidden[^>]*>v0\.2\.0\+4<\/a>/);
  });

  it('renders nothing when the version is unknown', () => {
    const html = renderToStaticMarkup(createElement(ReleaseLink, { label: releaseLabelFrom('1a2b3c4') }));
    expect(html).toBe('');
  });
});
