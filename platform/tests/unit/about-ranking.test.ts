import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ABOUT_INTRO } from '@/lib/about';

const src = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');

describe('copy and ranking (#171)', () => {
  it('F-171-AC10: the home page links About, not the whitepaper', () => {
    const home = src('app/markets-view.tsx');
    expect(home).toContain('href="/about"');
    expect(home).not.toMatch(/whitepaper/i);
  });

  it('F-171-AC11: About opens with why: open problems, settled by proof, prices that reward being right', () => {
    expect(ABOUT_INTRO).toMatch(/^qedmarket is a prediction market for open problems in mathematics\./);
    expect(ABOUT_INTRO).toContain('machine-checked proof');
    // How trading rewards being right is said in Why markets, below the intro (the intro was shortened, #235).
    expect(src('app/about/page.tsx')).toMatch(
      /only as far as your trade moves the price towards what turns\s+out to be true/,
    );
    // Search engines show the meta description: the same words.
    expect(src('app/about/page.tsx')).toContain('description: ABOUT_INTRO');
  });

  it('F-171-AC12: the ranking has no "Show agents" and ranks everyone alike', () => {
    expect(existsSync(new URL('../../src/app/ranking/AgentsToggle.tsx', import.meta.url))).toBe(false);
    expect(src('app/ranking/page.tsx')).toContain('agents: true');
    expect(src('app/ranking/RankingRows.tsx')).not.toContain('>agent<');
  });
});
