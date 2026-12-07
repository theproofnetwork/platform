import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AboutPage from '@/app/about/page';
import { releaseLabelFrom } from '@/lib/release';

describe('the running release label', () => {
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
});

describe('About site updates (#221, #337)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('links to the changelog alongside the known version', () => {
    vi.stubEnv('GIT_DESCRIBE', 'v0.2.0-4-g1a2b3c4');
    const html = renderToStaticMarkup(createElement(AboutPage));
    expect(html).toMatch(/<a [^>]*href="\/changelog"[^>]*>Changelog and roadmap<\/a>/);
    expect(html).toContain('Version v0.2.0+4');
  });

  it('links to the changelog even when the version is unknown', () => {
    vi.stubEnv('GIT_DESCRIBE', '1a2b3c4');
    const html = renderToStaticMarkup(createElement(AboutPage));
    expect(html).toContain('href="/changelog"');
    expect(html).not.toContain('Version ');
  });
});
