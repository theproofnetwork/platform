import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VerifierCard } from '@/components/cards/VerifierMark';
import type { CardVerifier } from '@/lib/cards';
import { cleanVersion, cleanVersions, toolLabel, VerifierVersions } from '@/lib/verifier-versions';

describe('I79: the versions a verifier declares', () => {
  it('are a few tools by name, each a plain version string', () => {
    expect(VerifierVersions.parse({ lean: 'v4.34.0-rc2', 'lean4-export': '3.1.0+build_7' })).toEqual({
      lean: 'v4.34.0-rc2',
      'lean4-export': '3.1.0+build_7',
    });
    for (const bad of [
      { lean: 'a b' },
      { lean: '<script>' },
      { lean: 'v4​' },
      { lean: 'v4.34.0-rс2' }, // a Cyrillic с
      { 'Lean ✔': 'v4' },
      { '-lean': 'v4' },
      { a: '1', b: '1', c: '1', d: '1', e: '1', f: '1' },
    ]) {
      expect(VerifierVersions.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('only plain version strings are shown', () => {
    expect(cleanVersion('v4.21.0')).toBe('v4.21.0');
    expect(cleanVersion('a b')).toBeNull();
    expect(cleanVersion('<script>')).toBeNull();
    expect(cleanVersion(4)).toBeNull();
    expect(cleanVersions({ z: '1', lean: 'v4', bad: '<b>', 'Not A Key': '1' })).toEqual({ lean: 'v4', z: '1' });
    expect(cleanVersions(['v4'])).toEqual({});
    expect(cleanVersions(null)).toEqual({});
    expect(toolLabel('lean')).toBe('Lean');
  });

  it('the verifier card shows them, for any verifier', () => {
    const verifier: CardVerifier = {
      slug: 'community',
      name: 'Lean 4 (community rules)',
      repoUrl: 'https://github.com/o/r',
      commit: 'c'.repeat(40),
      folder: 'verifier',
      official: false,
      versions: { lean: 'v4.34.0-rc2', comparator: '2312244' },
    };
    const html = renderToStaticMarkup(createElement(VerifierCard, { verifier }));
    expect(html).toContain('Lean v4.34.0-rc2 · Comparator 2312244');
    const none = renderToStaticMarkup(createElement(VerifierCard, { verifier: { ...verifier, versions: {} } }));
    expect(none).not.toContain('What it checks with');
  });
});
