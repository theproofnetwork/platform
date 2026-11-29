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

const render = (verifiers: CreateVerifier[], index = 0) =>
  renderToStaticMarkup(createElement(VerifierChoice, { verifiers, index, onChange: () => {}, disabled: false }));

describe('the Open-market page picks the verifier from cards (#78)', () => {
  it('I78: one radio card per verifier, the picked one checked', () => {
    const html = render([verifier('lean', true), verifier('community', false)], 1);
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Verifier"');
    const radios = [...html.matchAll(/<button[^>]*role="radio"[^>]*>/g)].map((m) => m[0]);
    expect(radios).toHaveLength(2);
    expect(radios[0]).toContain('aria-checked="false"');
    expect(radios[1]).toContain('aria-checked="true"');
  });

  it('I78: each card says what its verifier card says: official or third-party, what it checks with, the folder and commit', () => {
    const html = render([verifier('lean', true), verifier('community', false)]);
    expect(html).toContain('aria-label="official verifier"');
    expect(html).toContain('by qedmarket');
    expect(html).toContain('Lean v4.34.0-rc2');
    expect(html).toContain('verifiers/lean · c25d06c');
    expect(html).toContain('third-party');
    expect(html).toContain('Lean 4 with a prebuilt Mathlib.');
  });

  it('I78: each card links to its verifier’s page, outside the radio button', () => {
    const html = render([verifier('lean', true), verifier('community', false)]);
    expect(html).toMatch(/<a [^>]*href="\/verifiers\/lean"/);
    expect(html).toMatch(/<a [^>]*href="\/verifiers\/community"/);
    // No link inside a radio button: a button can't hold another control.
    for (const button of html.match(/<button[^>]*role="radio"[\s\S]*?<\/button>/g) ?? [])
      expect(button).not.toContain('<a ');
  });

  it('I78: a verifier being prepared says so on its card', () => {
    expect(render([verifier('lean', true, { state: 'preparing' })])).toContain('Being prepared');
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
