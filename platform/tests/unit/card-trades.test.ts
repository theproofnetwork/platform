import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Sparkline } from '@/components/cards/Sparkline';

describe('market cards (#171)', () => {
  it('F-171-AC7: the price history is drawn by trade, evenly spaced, not by time', () => {
    // Two trades a minute apart, then one a month later: by time the first two would sit on top of each other.
    const html = renderToStaticMarkup(
      createElement(Sparkline, {
        points: [
          { at: '2026-10-01T10:00:00Z', yes: 0.5 },
          { at: '2026-10-01T10:01:00Z', yes: 0.6 },
          { at: '2026-11-01T10:00:00Z', yes: 0.7 },
        ],
        now: '2026-11-29T10:00:00Z',
        height: 60,
      }),
    );
    const d = /<path d="([^"]+)"/.exec(html)![1];
    const xs = [...d.matchAll(/[ML]([\d.]+),/g)].map((m) => Number(m[1]));
    expect(xs).toHaveLength(3);
    expect(xs[1] - xs[0]).toBeCloseTo(xs[2] - xs[1]);
  });

  it('market and challenge cards label their verifier', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../src/components/cards/Cards.tsx', import.meta.url), 'utf8');
    expect(src.match(/<VerifierMark verifier=\{card.verifier\}/g)).toHaveLength(2);
  });
});
