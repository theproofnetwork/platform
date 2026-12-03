import { describe, expect, it } from 'vitest';
import { parseSearch } from '@/lib/query';
import { MAX_TAGS, normalizeTag, normalizeTags, tagHref, tagQuery } from '@/lib/tags';

describe('tags', () => {
  it('have one spelling: lower case, dashes, underscores and runs of spaces as one space', () => {
    expect(normalizeTag('Millennium Problem')).toBe('millennium problem');
    expect(normalizeTag(' millennium-problem ')).toBe('millennium problem');
    expect(normalizeTag('MILLENNIUM__problem')).toBe('millennium problem');
    expect(normalizeTag('Erdős problem')).toBe('erdős problem');
    expect(normalizeTag("Hilbert's 8th")).toBe("hilbert's 8th");
  });

  it('are letters, digits and spaces only, up to 40 characters', () => {
    for (const bad of ['', '  ', '<b>', 'a/b', 'a, b', '"quoted"', 'x'.repeat(41), "'lead", 'end.']) {
      expect(normalizeTag(bad), bad).toBeNull();
    }
    expect(normalizeTag('x'.repeat(40))).toBe('x'.repeat(40));
  });

  it('drop repeats and refuse more than the limit', () => {
    expect(normalizeTags(['A b', 'a-b', 'c'])).toEqual({ tags: ['a b', 'c'] });
    expect(normalizeTags(Array.from({ length: MAX_TAGS + 1 }, (_, i) => `t${i}`))).toHaveProperty('error');
    expect(normalizeTags(['ok', '<no>'])).toHaveProperty('error');
  });

  it('link to the home page with the tag, and to a search the search syntax reads back', () => {
    expect(tagQuery('number theory')).toBe('tag:"number theory"');
    expect(tagQuery('primes')).toBe('tag:primes');
    // The filter bar's tag (#336); tests/unit/home-query.test.ts reads it back as this search.
    expect(tagHref('millennium problem')).toBe('/?tag=millennium+problem');
    expect(parseSearch(tagQuery('millennium problem')).node).toEqual({
      kind: 'tag',
      op: '=',
      value: 'millennium problem',
    });
  });

  it('are a search field: tag: and tags:, negated, with bad values searched as text', () => {
    expect(parseSearch('-tags:Number-Theory').node).toEqual({
      kind: 'not',
      item: { kind: 'tag', op: '=', value: 'number theory' },
    });
    expect(parseSearch('tag!=primes').node).toEqual({ kind: 'tag', op: '!=', value: 'primes' });
    // Not a tag: searched as text instead (#275).
    const bad = parseSearch('tag:<b> collatz');
    expect(bad.errors).toEqual([]);
    expect(bad.asText).toHaveLength(1);
    expect(bad.node).toMatchObject({ kind: 'text', include: ['"tag:<b>"', 'collatz'] });
    expect(parseSearch('tag:primes').fields.has('tag')).toBe(true);
  });
});
