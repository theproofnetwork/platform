import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  containsPattern,
  dateRange,
  MAX_SEARCH_TERMS,
  parseSearch,
  prefixOf,
  rankTerms,
  websearchOf,
  type SearchNode,
} from '@/lib/query';

const text = (include: string[], exclude: string[] = []): SearchNode => ({ kind: 'text', include, exclude });

describe('parseSearch', () => {
  it('merges the words of an AND into one text node', () => {
    const { node, errors } = parseSearch('there are infinitely many twin primes');
    expect(errors).toEqual([]);
    expect(node).toEqual(text(['there', 'are', 'infinitely', 'many', 'twin', 'primes']));
  });

  it('keeps phrases quoted and negations on their side', () => {
    expect(parseSearch('prime "twin primes" -goldbach -"weak form"').node).toEqual(
      text(['prime', '"twin primes"'], ['goldbach', '"weak form"']),
    );
    expect(parseSearch('`back ticks`').node).toEqual(text(['"back ticks"']));
  });

  it('reads every field with its operators and aliases', () => {
    const text = parseSearch('t:"twin primes" thm:twin_prime mod:NumberTheory repo:mathlib ver:lean by:alice');
    expect(text.errors).toEqual([]);
    expect(text.node).toEqual({
      kind: 'and',
      items: [
        { kind: 'match', field: 'title', op: '=', value: 'twin primes' },
        { kind: 'match', field: 'theorem', op: '=', value: 'twin_prime' },
        { kind: 'match', field: 'module', op: '=', value: 'NumberTheory' },
        { kind: 'match', field: 'repo', op: '=', value: 'mathlib' },
        { kind: 'match', field: 'verifier', op: '=', value: 'lean' },
        { kind: 'match', field: 'creator', op: '=', value: 'alice' },
      ],
    });
    const rest = parseSearch('yes>=70 vol<1.5 fills!=0 s:Closed deadline<2027');
    expect(rest.errors).toEqual([]);
    expect(rest.node).toEqual({
      kind: 'and',
      items: [
        { kind: 'compare', field: 'yes', op: '>=', value: '70' },
        { kind: 'compare', field: 'volume', op: '<', value: '1.5' },
        { kind: 'compare', field: 'trades', op: '!=', value: '0' },
        { kind: 'status', op: '=', value: 'closed' },
        { kind: 'due', op: '<', from: '2027-01-01T00:00:00.000Z', to: '2028-01-01T00:00:00.000Z' },
      ],
    });
    expect([...text.fields, ...rest.fields].sort()).toEqual([
      'creator',
      'due',
      'module',
      'repo',
      'status',
      'theorem',
      'title',
      'trades',
      'verifier',
      'volume',
      'yes',
    ]);
  });

  it('treats an unknown key as text', () => {
    expect(parseSearch('Lemma: primes').node).toEqual(text(['Lemma:', 'primes']));
    expect(parseSearch('http://x.org').node).toEqual(text(['http://x.org']));
  });

  it('drops a bad filter with an error, keeping the rest', () => {
    const { node, errors } = parseSearch(
      'prime yes>abc status:void yes>150 title>x trades>1.5 by: due:2027-13 due<soon',
    );
    expect(node).toEqual(text(['prime']));
    expect(errors).toHaveLength(8);
  });

  it('accepts a trailing % on yes, and key:>n on number and date fields only', () => {
    expect(parseSearch('yes>50%').node).toEqual({ kind: 'compare', field: 'yes', op: '>', value: '50' });
    expect(parseSearch('volume:>0').node).toEqual({ kind: 'compare', field: 'volume', op: '>', value: '0' });
    expect(parseSearch('due:>=2027-06').node).toMatchObject({ kind: 'due', op: '>=' });
    expect(parseSearch('title:<x').node).toEqual({ kind: 'match', field: 'title', op: '=', value: '<x' });
    expect(parseSearch('volume:>').errors).toHaveLength(1);
  });

  it('groups with OR and parentheses', () => {
    expect(parseSearch('(verifier:lean OR repo:mathlib) prime').node).toEqual({
      kind: 'and',
      items: [
        text(['prime']),
        {
          kind: 'or',
          items: [
            { kind: 'match', field: 'verifier', op: '=', value: 'lean' },
            { kind: 'match', field: 'repo', op: '=', value: 'mathlib' },
          ],
        },
      ],
    });
    expect(parseSearch('a or b').node).toEqual({ kind: 'or', items: [text(['a']), text(['b'])] });
  });

  it('negates filters and groups, and a multi-word group is "not both"', () => {
    expect(parseSearch('-status:resolved').node).toEqual({
      kind: 'not',
      item: { kind: 'status', op: '=', value: 'resolved' },
    });
    expect(parseSearch('-(a b)').node).toEqual({ kind: 'not', item: text(['a', 'b']) });
    expect(parseSearch('-(a)').node).toEqual(text([], ['a']));
  });

  it('forgives unbalanced parentheses, dangling ORs and lone dashes', () => {
    expect(parseSearch('a) b').node).toEqual(text(['a', 'b']));
    expect(parseSearch('(a OR b').node).toEqual({ kind: 'or', items: [text(['a']), text(['b'])] });
    expect(parseSearch('OR a OR').node).toEqual(text(['a']));
    expect(parseSearch('a - b').node).toEqual(text(['a', 'b']));
    expect(parseSearch('()').node).toBeNull();
    expect(parseSearch('--a').node).toEqual(text([], ['a']));
  });

  it('never throws, and never lets a quote into a word', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        const { node } = parseSearch(s);
        const walk = (n: SearchNode): void => {
          if (n.kind === 'and' || n.kind === 'or') n.items.forEach(walk);
          else if (n.kind === 'not') walk(n.item);
          else if (n.kind === 'text') {
            for (const f of [...n.include, ...n.exclude]) expect(f).toMatch(/^("[^"]+"|[^"\s-][^"\s]*)$/);
          } else if (n.kind === 'compare') expect(n.value).toMatch(/^\d+(\.\d+)?$/);
        };
        if (node) walk(node);
      }),
    );
  });
});

describe('dateRange', () => {
  it('reads a UTC year, month or day as [from, to)', () => {
    expect(dateRange('2027')).toEqual({ from: '2027-01-01T00:00:00.000Z', to: '2028-01-01T00:00:00.000Z' });
    expect(dateRange('2027-12')).toEqual({ from: '2027-12-01T00:00:00.000Z', to: '2028-01-01T00:00:00.000Z' });
    expect(dateRange('2028-02-29')).toEqual({ from: '2028-02-29T00:00:00.000Z', to: '2028-03-01T00:00:00.000Z' });
  });
  it('refuses what is not a date', () => {
    for (const bad of ['2027-02-30', '2027-0', '2027-13', '27', 'soon', '2027-06-01T00:00']) {
      expect(dateRange(bad)).toBeNull();
    }
  });
  it('refuses years Postgres would not read back: before 1000, or whose end is in year 10000', () => {
    for (const bad of ['9999', '9999-12', '9999-12-31', '0099', '0000']) expect(dateRange(bad)).toBeNull();
    expect(dateRange('9998-12-31')?.to).toBe('9999-01-01T00:00:00.000Z');
    expect(dateRange('1000')?.from).toBe('1000-01-01T00:00:00.000Z');
  });
});

describe('the term cap', () => {
  const leaves = (n: SearchNode | null): number =>
    n === null
      ? 0
      : n.kind === 'and' || n.kind === 'or'
        ? n.items.reduce((s, i) => s + leaves(i), 0)
        : n.kind === 'not'
          ? leaves(n.item)
          : 1;

  it('keeps the first terms of a long OR chain and says so', () => {
    const words = Array.from({ length: 38 }, (_, i) => `x${i}`);
    const { node, errors } = parseSearch(words.join(' OR '));
    expect(leaves(node)).toBe(MAX_SEARCH_TERMS);
    expect(errors).toEqual([`${38 - MAX_SEARCH_TERMS} more terms: at most ${MAX_SEARCH_TERMS} are used`]);
  });
  it('counts a long plain query as one term', () => {
    const words = Array.from({ length: 30 }, (_, i) => `w${i}`);
    const { node, errors } = parseSearch(words.join(' '));
    expect(errors).toEqual([]);
    expect(node).toEqual(text(words));
  });
  it('forgets a dropped status filter, so the page keeps its own', () => {
    const { fields } = parseSearch(`${Array.from({ length: MAX_SEARCH_TERMS }, (_, i) => `t:a${i}`).join(' ')} s:open`);
    expect(fields.has('status')).toBe(false);
    expect(fields.has('title')).toBe(true);
  });
  it('never leaves more than the cap', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        expect(leaves(parseSearch(s).node)).toBeLessThanOrEqual(MAX_SEARCH_TERMS);
      }),
    );
  });
});

describe('reading the tree', () => {
  it('websearchOf and prefixOf', () => {
    expect(websearchOf({ include: ['a', '"b c"'], exclude: ['d'] })).toBe('a "b c" -d');
    expect(prefixOf({ include: ['twin', 'prim'], exclude: [] })).toBe('twin & prim:*');
    expect(prefixOf({ include: ['a'], exclude: ['d'] })).toBeNull();
    expect(prefixOf({ include: ['"a b"'], exclude: [] })).toBeNull();
  });

  it('containsPattern escapes LIKE metacharacters', () => {
    expect(containsPattern('50%_off\\')).toBe('%50\\%\\_off\\\\%');
  });
});

describe('rankTerms', () => {
  const terms = (q: string) => rankTerms(parseSearch(q).node);

  it('collects the words and phrases looked for, across AND and OR', () => {
    expect(terms('twin "prime gaps" status:open')).toEqual(['twin', '"prime gaps"']);
    expect(terms('(collatz OR goldbach) yes>=50')).toEqual(['collatz', 'goldbach']);
  });

  it('leaves out negated words and groups, and is empty without words', () => {
    expect(terms('conjecture -twin')).toEqual(['conjecture']);
    expect(terms('conjecture -(twin OR prime)')).toEqual(['conjecture']);
    expect(terms('status:open yes>=50')).toEqual([]);
    expect(terms('-twin')).toEqual([]);
    expect(rankTerms(null)).toEqual([]);
  });
});
