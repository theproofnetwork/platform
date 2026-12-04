import { describe, expect, it } from 'vitest';
import { navLinks } from '@/lib/nav';

describe('the header bar (issue #77)', () => {
  it('I77-AC1: Markets, Portfolio, Ranking, Open, Submit and About, in that order; Portfolio only when signed in', () => {
    expect(navLinks(true).map((l) => [l.label, l.href])).toEqual([
      ['Markets', '/'],
      ['Portfolio', '/portfolio'],
      ['Ranking', '/ranking'],
      ['Open', '/create'],
      ['Submit', '/submit'],
      ['About', '/about'],
    ]);
    expect(navLinks(false).map((l) => l.label)).toEqual(['Markets', 'Ranking', 'Open', 'Submit', 'About']);
  });

  it('F-366: About is in the top bar for everyone, signed in or not; the footer keeps it and links the source', async () => {
    expect(navLinks(false).some((l) => l.label === 'About' && l.href === '/about')).toBe(true);
    const { FOOTER_LINKS } = await import('@/components/Footer');
    expect(FOOTER_LINKS.map((l) => l.label)).toEqual([
      'About',
      'Terms',
      'Privacy',
      'API',
      'Site numbers',
      'Changelog',
      'GitHub',
    ]);
    expect(FOOTER_LINKS.find((l) => l.label === 'GitHub')?.href).toBe('https://github.com/theproofnetwork/platform');
  });

  it('F-221: the footer links the changelog, which has the roadmap as a section', async () => {
    const { FOOTER_LINKS } = await import('@/components/Footer');
    expect(FOOTER_LINKS.find((l) => l.label === 'Changelog')?.href).toBe('/changelog');
    // Once: the footer has no second link to the changelog, and the GitHub link is still alone.
    expect(FOOTER_LINKS.filter((l) => l.href.endsWith('/changelog'))).toHaveLength(1);
    expect(FOOTER_LINKS.filter((l) => l.label === 'GitHub')).toHaveLength(1);
  });
});

describe('the header bar’s current tab (#78)', () => {
  it('I78: a tab is current on its page and the pages under it, not on another', async () => {
    const { inTab } = await import('@/components/NavTabs');
    expect(inTab('/markets', '/markets')).toBe(true);
    expect(inTab('/portfolio', '/portfolio')).toBe(true);
    expect(inTab('/ranking/x', '/ranking')).toBe(true);
    expect(inTab('/', '/markets')).toBe(false);
    expect(inTab('/marketsx', '/markets')).toBe(false);
  });
});

describe('one page for every market (#171)', () => {
  it('F-171-AC6: the Markets tab is the home page, which lists every market; /markets redirects there', async () => {
    expect(navLinks(false)[0]).toMatchObject({ label: 'Markets', href: '/' });
    const { readFileSync } = await import('node:fs');
    const page = readFileSync(new URL('../../src/app/markets/page.tsx', import.meta.url), 'utf8');
    expect(page).toContain('redirect(`/${queryString(await searchParams)}`)');
  });
});
