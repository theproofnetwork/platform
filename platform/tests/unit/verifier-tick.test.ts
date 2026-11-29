import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VerifierMark } from '@/components/cards/VerifierMark';
import type { CardVerifier } from '@/lib/cards';

const verifier = (official: boolean): CardVerifier => ({
  slug: official ? 'lean' : 'community-checker',
  name: official ? 'Lean 4 + Mathlib (leanvfy)' : 'Community Checker',
  repoUrl: 'https://github.com/example/x',
  commit: 'c'.repeat(40),
  folder: 'verifier',
  official,
  versions: {},
});

describe('#78: the verifier mark’s tick explains itself at once', () => {
  it('through the kit’s tooltip, not a title that waits', () => {
    for (const official of [true, false]) {
      const html = renderToStaticMarkup(createElement(VerifierMark, { verifier: verifier(official) }));
      expect(html).not.toMatch(/title="(Official verifier|Not maintained)/);
      // The kit's Tip (Radix Tooltip) marks its trigger with data-state.
      expect(html).toContain('data-state="closed"');
      if (official) expect(html).toContain('aria-label="official verifier"');
      // No "third-party" on the card (#78): its hover card says so. A long name is cut with an ellipsis.
      else expect(html).not.toContain('third-party');
      expect(html).toContain('truncate');
    }
  });
});
