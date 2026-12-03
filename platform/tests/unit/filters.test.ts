import { describe, expect, it } from 'vitest';
import { hrefWith, inOrder, joinWords, many, matchOf, nameMatches, sameValues, searchNames } from '@/lib/filters';

/** Issue #336: what the filter bar does apart from the page. */

const names = ['ETH Zürich', 'University of Zurich', 'Example University', 'Oxford', 'EPFL Lausanne'];
const find = (query: string) => searchNames(names, query, (n) => n);

describe('searching a list of names (#336)', () => {
  it('F-336-AC1: nothing typed gives every name, in the order given', () => {
    expect(find('')).toEqual(names);
    expect(find('   ')).toEqual(names);
  });

  it('F-336-AC1: ignores case and accents, both ways', () => {
    expect(find('zurich')).toEqual(['ETH Zürich', 'University of Zurich']);
    expect(find('ZÜRICH')).toEqual(['ETH Zürich', 'University of Zurich']);
  });

  it('F-336-AC1: every word typed has to be in the name, in any order', () => {
    expect(find('univ zurich')).toEqual(['University of Zurich']);
    expect(find('zurich univ')).toEqual(['University of Zurich']);
    expect(find('zurich oxford')).toEqual([]);
  });

  it('F-336-AC1: a name that starts with it comes first, then a name with a word that does, then the rest', () => {
    const list = ['Reunion', 'Example University', 'University of Zurich', 'Unification Lab'];
    expect(searchNames(list, 'uni', (n) => n)).toEqual([
      'University of Zurich',
      'Unification Lab',
      'Example University',
      'Reunion',
    ]);
  });

  it('F-336-AC1: finds in the middle of a word, last', () => {
    expect(find('sanne')).toEqual(['EPFL Lausanne']);
  });
});

describe('matching a trader (#336)', () => {
  it('F-336-AC2: the words may be in the handle or in the name, in any case', () => {
    expect(nameMatches('ada', 'ada_l', 'Ada Lovelace')).toBe(true);
    expect(nameMatches('LOVE ada', 'someone', 'Ada Lovelace')).toBe(true);
    expect(nameMatches('ada bob', 'ada_l', 'Ada Lovelace')).toBe(false);
  });

  it('F-336-AC2: nothing typed matches everyone, and accents do not matter', () => {
    expect(nameMatches('', 'ada_l', 'Ada')).toBe(true);
    expect(nameMatches('jose', 'jose', 'José Núñez')).toBe(true);
    expect(nameMatches('nunez', 'x', 'José Núñez')).toBe(true);
  });
});

describe('the address of a filtered list (#336)', () => {
  const defaults = { sort: 'netWorth', order: 'desc' };

  it('F-336-AC3: leaves out what is empty, unset or at its default, so a list has one address', () => {
    expect(hrefWith('/ranking', { sort: 'netWorth', order: 'desc', trader: null, institution: '' }, {}, defaults)).toBe(
      '/ranking',
    );
  });

  it('F-336-AC3: a patch changes one parameter and keeps the rest, and null removes one', () => {
    const now = { sort: 'roi', order: 'asc', institution: 'ETH Zurich' };
    expect(hrefWith('/ranking', now, { trader: 'ada' }, defaults)).toBe(
      '/ranking?sort=roi&order=asc&institution=ETH+Zurich&trader=ada',
    );
    expect(hrefWith('/ranking', now, { institution: null }, defaults)).toBe('/ranking?sort=roi&order=asc');
    expect(hrefWith('/ranking', now, { sort: 'netWorth', order: 'desc', institution: null }, defaults)).toBe(
      '/ranking',
    );
  });

  it('F-336-AC3: writes what is not a plain character so the address reads back the same', () => {
    const href = hrefWith('/ranking', {}, { institution: 'A & B', trader: 'ü=1' }, defaults);
    const back = new URL(href, 'http://x.test').searchParams;
    expect(back.get('institution')).toBe('A & B');
    expect(back.get('trader')).toBe('ü=1');
  });
});

describe('a filter with several values (#336)', () => {
  it('F-336-AC5: a parameter given more than once reads as a list, trimmed, without blanks or repeats', () => {
    expect(many(undefined)).toEqual([]);
    expect(many('a')).toEqual(['a']);
    expect(many(['a', ' b ', '', 'a', '  '])).toEqual(['a', 'b']);
    expect(many(['a', 'b', 'c'], 2)).toEqual(['a', 'b']);
  });

  it('F-336-AC5: values are written once each, and the same values in any order are the default', () => {
    expect(hrefWith('/', {}, { tag: ['algebra', 'geometry'] })).toBe('/?tag=algebra&tag=geometry');
    expect(hrefWith('/', { tag: ['algebra'] }, { tag: [] })).toBe('/');
    const defaults = { status: ['open', 'resolved'] };
    expect(hrefWith('/', {}, { status: ['resolved', 'open'] }, defaults)).toBe('/');
    expect(hrefWith('/', {}, { status: ['open'] }, defaults)).toBe('/?status=open');
    // A list that holds a comma or an ampersand reads back the same.
    const back = new URL(hrefWith('/', {}, { tag: ['a,b', 'c&d'] }), 'http://x.test').searchParams;
    expect(back.getAll('tag')).toEqual(['a,b', 'c&d']);
  });

  it('F-336-AC5: compares lists whatever the order, and puts values in the order of a list', () => {
    expect(sameValues(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameValues(['a'], ['a', 'b'])).toBe(false);
    expect(inOrder(['c', 'x', 'a', 'y'], ['a', 'b', 'c'])).toEqual(['a', 'c', 'x', 'y']);
  });

  it('F-336-AC5: "match=any" is "or", and "and" otherwise', () => {
    expect(matchOf('any')).toBe('or');
    expect(matchOf(['any', 'all'])).toBe('or');
    expect(matchOf('all')).toBe('and');
    expect(matchOf(undefined)).toBe('and');
    expect(matchOf('nonsense')).toBe('and');
  });

  it('F-336-AC5: a chip says the values with "and" or "or", and a few of many', () => {
    expect(joinWords([], 'and')).toBe('');
    expect(joinWords(['a'], 'or')).toBe('a');
    expect(joinWords(['a', 'b'], 'and')).toBe('a and b');
    expect(joinWords(['a', 'b', 'c'], 'or')).toBe('a, b or c');
    expect(joinWords(['a', 'b', 'c', 'd', 'e'], 'and')).toBe('a, b and 3 more');
  });
});
