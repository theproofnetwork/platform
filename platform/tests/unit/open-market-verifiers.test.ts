import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VerifierChoice } from '@/app/create/CreateLive';
import { pickOrder, type CreateVerifier } from '@/lib/create-market';

const SHA = 'c25d06c'.padEnd(40, '0');

function verifier(slug: string, official: boolean, over: Partial<CreateVerifier> = {}): CreateVerifier {
  return {
    id: `id-${slug}`,
    slug,
    name: official ? 'Lean 4 + Mathlib' : 'Community checker',
    description: official ? 'Lean 4 with a prebuilt Mathlib.' : null,
    source: 'required',
    fields: {},
    checks: false,
    state: 'ready',
    card: {
      slug,
      name: official ? 'Lean 4 + Mathlib' : 'Community checker',
      repoUrl: 'https://github.com/x/y',
      commit: SHA,
      folder: `verifiers/${slug}`,
      official,
      versions: official ? { lean: 'v4.34.0-rc2' } : {},
    },
    ...over,
  };
}

const render = (verifiers: CreateVerifier[], index = 0, disabled = false) =>
  renderToStaticMarkup(createElement(VerifierChoice, { verifiers, index, onChange: () => {}, disabled }));

describe('the Open-market verifier dropdown', () => {
  it('shows just the selected verifier when closed', () => {
    const html = render([verifier('lean', true), verifier('community', false)], 1);
    expect(html).toMatch(/<button[^>]*role="combobox"[^>]*aria-expanded="false"[^>]*aria-label="Verifier"/);
    expect(html).toContain('Community checker');
    expect(html).toContain('Third-party');
    expect(html).not.toContain('Lean 4 + Mathlib');
  });

  it('shows the selected verifier’s status and a one-line description', () => {
    const html = render([verifier('lean', true), verifier('community', false)]);
    expect(html).toContain('Official');
    expect(html).toMatch(/<span class="[^"]*\btruncate\b[^"]*">Lean 4 with a prebuilt Mathlib\.<\/span>/);
  });

  it('links to the selected verifier’s details outside the dropdown', () => {
    const html = render([verifier('lean', true), verifier('community', false)]);
    expect(html).toMatch(/<a [^>]*href="\/verifiers\/lean"/);
    expect(html).not.toContain('href="/verifiers/community"');
    expect(html.match(/<button[^>]*role="combobox"[\s\S]*?<\/button>/)?.[0]).not.toContain('<a ');
  });

  it('indicates when the selected verifier is preparing and disables the selector while busy', () => {
    const html = render([verifier('lean', true, { state: 'preparing' })], 0, true);
    expect(html).toContain('Preparing');
    expect(html).toMatch(/<button[^>]*role="combobox"[^>]*disabled=""/);
  });

  it('I78: the official verifiers come first, then those ready, each kept in the listed order', () => {
    const list = [
      { id: 'a', official: false, state: 'ready' },
      { id: 'b', official: true, state: 'preparing' },
      { id: 'c', official: false, state: 'preparing' },
      { id: 'd', official: true, state: 'ready' },
      { id: 'e', official: false, state: 'ready' },
    ];
    expect(pickOrder(list).map((v) => v.id)).toEqual(['d', 'b', 'a', 'e', 'c']);
    expect(list.map((v) => v.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});
