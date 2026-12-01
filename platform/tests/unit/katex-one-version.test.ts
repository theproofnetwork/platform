import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Markdown } from '@/components/Markdown';

/**
 * Issue #266: rehype-katex rendered with its own KaTeX 0.16 while the page loads KaTeX 0.18's stylesheet, whose
 * classes are renamed (`sizing` → `katex-sizing`, …): subscripts came out full size and `\overline` vanished.
 */
describe('one KaTeX, markup and stylesheet alike (#266)', () => {
  it('F-266-AC1: rehype-katex renders with the KaTeX the page’s stylesheet comes from', () => {
    const app = createRequire(import.meta.url)('katex/package.json').version;
    const fromRehype = createRequire(createRequire(import.meta.url).resolve('rehype-katex'))('katex/package.json');
    expect(fromRehype.version).toBe(app);
  });

  it('F-266-AC2: a formula’s classes are ones the loaded stylesheet styles', () => {
    const html = renderToStaticMarkup(createElement(Markdown, null, 'Let $x_3 > 0$ and $\\overline{\\mathbb R^3_+}$.'));
    const css = readFileSync(createRequire(import.meta.url).resolve('katex/dist/katex.min.css'), 'utf8');
    for (const cls of ['katex-sizing', 'katex-overline', 'katex-strut', 'katex-base']) {
      expect(html).toContain(cls);
      expect(css).toContain(`.${cls}`);
    }
    // No unprefixed class the 0.18 stylesheet no longer has.
    const classes = [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1].split(' '));
    expect(classes.filter((c) => ['sizing', 'overline', 'strut', 'base'].includes(c))).toEqual([]);
  });
});
