/** Staging's statements (issue #182): what `seed-staging.ts` asks for, and how it describes them. */
import { describe, expect, it } from 'vitest';
import { normalizeTags } from '@/lib/tags';
import { COMMIT, STATEMENTS, describe as describeStatement, type IndexEntry } from '../../scripts/seed-staging';

describe('staging statements', () => {
  it('U182: are pinned to a full commit, each once, with valid tags and due dates in the future', () => {
    expect(COMMIT).toMatch(/^[0-9a-f]{40}$/);
    const keys = STATEMENTS.map((s) => `${s.module} ${s.theorem}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const s of STATEMENTS) {
      expect(normalizeTags(s.tags)).toEqual({ tags: s.tags });
      expect(s.dueInDays.length).toBeGreaterThan(0);
      for (const d of s.dueInDays) expect(d).toBeGreaterThan(0);
      expect(s.yesLean).toBeGreaterThan(0);
      expect(s.yesLean).toBeLessThan(1);
    }
  });

  it('U182: describes a statement with its source, its licence and the yes-or-no warning', () => {
    const entry: IndexEntry = {
      module: 'FormalConjectures.Wikipedia.TwinPrimes',
      theorem: 'TwinPrimes.twin_primes',
      question: 'yes_no',
      license: 'CC-BY-4.0',
      source: { name: 'formal-conjectures', url: 'https://github.com/x/y', commit: 'a'.repeat(40) },
    };
    const text = describeStatement(STATEMENTS[1], entry);
    expect(text.startsWith(STATEMENTS[1].summary)).toBe(true);
    expect(text).toContain('it may be false');
    expect(text).toContain('licensed CC-BY-4.0');
    expect(text).toContain('`aaaaaaaaaaaa`');
    const prove2me = describeStatement(STATEMENTS[0], {
      ...entry,
      question: null,
      license: 'Apache-2.0',
      source: { name: 'prove2me', url: 'https://prove2.me/m/1', id: 'thm-1' },
    });
    expect(prove2me).not.toContain('may be false');
    expect(prove2me).toContain('[Prove2Me](https://prove2.me/m/1) (theorem `thm-1`)');
  });
});
