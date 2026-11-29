import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Sparkline } from '@/components/cards/Sparkline';

describe('a market card’s price history', () => {
  it('#78: its right end reads "now", not "today", as every chart does', () => {
    const html = renderToStaticMarkup(
      createElement(Sparkline, {
        points: [
          { at: '2026-11-01T00:00:00Z', yes: 0.4 },
          { at: '2026-11-20T00:00:00Z', yes: 0.6 },
        ],
        now: '2026-11-29T00:00:00Z',
      }),
    );
    expect(html).toContain('>now</text>');
    expect(html).not.toMatch(/today/i);
    expect(html).toContain('>01.11.26</text>');
  });
});
