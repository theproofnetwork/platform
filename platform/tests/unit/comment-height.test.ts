import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Clamped, COMMENT_MAX_EM } from '@/components/Clamped';

/** Issue #206: one comment can't make a problem's page endless for every visitor. */
describe('a comment’s height (#206)', () => {
  it('F-206-AC1: a comment’s body is folded at a set height from the first render, before any script runs', () => {
    const html = renderToStaticMarkup(createElement(Clamped, null, createElement('p', null, 'x'.repeat(10_000))));
    expect(html).toContain(`max-height:${COMMENT_MAX_EM}em`);
    expect(html).toContain('overflow-hidden');
    expect(html).toContain('data-clamped="folded"');
    // Nothing to unfold is known before it's measured: no button yet.
    expect(html).not.toContain('Show more');
    expect(COMMENT_MAX_EM).toBeGreaterThanOrEqual(20);
    expect(COMMENT_MAX_EM).toBeLessThanOrEqual(40);
  });

  it('F-206-AC2: every comment’s body on a problem page goes through it', () => {
    const src = readFileSync('src/app/problems/[slug]/Comments.tsx', 'utf8');
    expect(src).toMatch(/<Clamped[^>]*>\s*<Markdown[^>]*>\s*\{c\.body\}/);
    // The body is rendered nowhere else in the file.
    expect(src.match(/\{c\.body\}/g)).toHaveLength(1);
  });
});
