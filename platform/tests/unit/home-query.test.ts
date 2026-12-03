import { describe, expect, it } from 'vitest';
import { parseSearch } from '@/lib/query';
import { tagHref } from '@/lib/tags';
import { homeQuery } from '@/server/home-list';

/** Issue #336: the filter bar's tag on the home page, read from the address. */
describe('the home page’s tag filter (#336)', () => {
  it('F-336-AC9: ?tag= is a tag: search, added to what was typed, which the search box keeps without it', () => {
    const only = homeQuery({ tag: 'number theory' });
    expect(only.tags).toEqual(['number theory']);
    expect(only.typed).toBeUndefined();
    expect(only.q).toBe('tag:"number theory"');
    expect(only.tagFilter).toBe('number theory');

    const both = homeQuery({ tag: 'primes', q: 'riemann' });
    expect(both.typed).toBe('riemann');
    expect(both.q).toBe('riemann tag:primes');
    expect(both.words).toBe(true);
    // A tag with other words is not "the tag searched for alone": nothing to mark in the tag list.
    expect(both.tagFilter).toBeUndefined();
  });

  it('F-336-AC9: spells the tag as tags are spelled, and ignores what cannot be one', () => {
    expect(homeQuery({ tag: 'Number-Theory' }).tags).toEqual(['number theory']);
    expect(homeQuery({ tag: '<script>' }).tags).toEqual([]);
    expect(homeQuery({ tag: '<script>' }).q).toBeUndefined();
    expect(homeQuery({ tag: '' }).q).toBeUndefined();
    expect(homeQuery({}).tags).toEqual([]);
  });

  it('F-336-AC9: a tag’s link on a problem or in the tag list is the filter, and reads back as the same search', () => {
    const sp = Object.fromEntries(new URL(tagHref('millennium problem'), 'http://x').searchParams);
    expect(sp).toEqual({ tag: 'millennium problem' });
    expect(parseSearch(homeQuery(sp).q!).node).toEqual({ kind: 'tag', op: '=', value: 'millennium problem' });
  });

  it('F-336-AC9: an old link that searches tag:… still works, as typed text', () => {
    const h = homeQuery({ q: 'tag:primes' });
    expect(h.typed).toBe('tag:primes');
    expect(h.tags).toEqual([]);
    expect(h.tagFilter).toBe('primes');
  });

  it('F-28: the order menu offers the default, then the other orders, the new ones among them', () => {
    const browsing = homeQuery({});
    // The menu offers the default first, so the others leave it out; the default itself is the page's to choose (#354).
    expect(browsing.sorts).not.toContain(browsing.defaultSort);
    expect(browsing.sorts).not.toContain('relevance');
    expect(browsing.sorts).not.toContain('trending');
    for (const s of ['new', 'participants', 'ending', 'uncertain', 'likely', 'unlikely', 'resolved'])
      expect([browsing.defaultSort, ...browsing.sorts]).toContain(s);
    const searching = homeQuery({ q: 'riemann', sort: 'uncertain' });
    expect(searching.defaultSort).toBe('relevance');
    expect(searching.sort).toBe('uncertain');
    expect(searching.sorts).toContain(browsing.defaultSort);
    // An order the menu doesn't have falls back to the default.
    expect(homeQuery({ sort: 'trending' }).sort).toBeUndefined();
    expect(homeQuery({ sort: 'relevance' }).sort).toBeUndefined();
  });
});

/** Issue #336: the filters take several values: tags "and" (or "or" on request), statuses "or". */
describe('the home page’s filters with several values (#336)', () => {
  const kinds = (q: string | undefined) => {
    const node = q ? parseSearch(q).node : null;
    return node && 'items' in node ? { kind: node.kind, items: node.items.map((i) => i.kind) } : node?.kind;
  };

  it('F-336-AC5: several tags are every one of them, in the order given', () => {
    const h = homeQuery({ tag: ['algebra', 'number theory'] });
    expect(h.tags).toEqual(['algebra', 'number theory']);
    expect(h.match).toBe('and');
    expect(h.q).toBe('tag:algebra tag:"number theory"');
    expect(kinds(h.q)).toEqual({ kind: 'and', items: ['tag', 'tag'] });
    // The same tag twice is one, and a tag that can't be one is left out.
    expect(homeQuery({ tag: ['algebra', 'Algebra', '<b>'] }).tags).toEqual(['algebra']);
  });

  it('F-336-AC5: ?match=any makes the tags "or", and a single tag has nothing to match', () => {
    const h = homeQuery({ tag: ['algebra', 'geometry'], match: 'any' });
    expect(h.match).toBe('or');
    expect(h.q).toBe('(tag:algebra OR tag:geometry)');
    expect(kinds(h.q)).toEqual({ kind: 'or', items: ['tag', 'tag'] });
    expect(homeQuery({ tag: 'algebra', match: 'any' }).q).toBe('tag:algebra');
    expect(homeQuery({ tag: ['algebra', 'geometry'], match: 'all' }).match).toBe('and');
  });

  it('F-336-AC5: several statuses are "or", and the list has no status of its own then', () => {
    const h = homeQuery({ status: ['resolved', 'open'] });
    expect(h.statuses).toEqual(['open', 'resolved']);
    expect(h.q).toBe('(status:open OR status:resolved)');
    expect(h.statusFilter).toBe('all');
    expect(kinds(h.q)).toEqual({ kind: 'or', items: ['status', 'status'] });
    // The address names no filter that has the page's own value.
    expect(homeQuery({ status: ['closed', 'resolved', 'open'] }).q).toBe(
      '(status:open OR status:closed OR status:resolved)',
    );
  });

  it('F-336-AC5: one status filters the list as it always did, "all" goes with no other, a bad one is ignored', () => {
    const one = homeQuery({ status: 'resolved' });
    expect(one).toMatchObject({ status: 'resolved', statuses: ['resolved'], statusFilter: 'resolved' });
    expect(one.q).toBeUndefined();
    const all = homeQuery({ status: ['open', 'all', 'resolved'] });
    expect(all).toMatchObject({ status: 'all', statuses: ['all'], statusFilter: 'all' });
    expect(all.q).toBeUndefined();
    expect(homeQuery({ status: 'bogus' })).toMatchObject({ status: 'open', statuses: [], statusFilter: 'open' });
    expect(homeQuery({}).statuses).toEqual([]);
  });

  it('F-336-AC5: tags, statuses and the words typed work together, and typed words with an OR stay together', () => {
    const h = homeQuery({ q: 'riemann', tag: ['primes', 'zeta'], status: ['open', 'closed'] });
    expect(h.typed).toBe('riemann');
    expect(h.q).toBe('riemann tag:primes tag:zeta (status:open OR status:closed)');
    expect(kinds(h.q)).toEqual({ kind: 'and', items: ['text', 'tag', 'tag', 'or'] });

    // Without the parentheses "a OR b tag:x" would be "a, or b with the tag".
    const withOr = homeQuery({ q: 'riemann OR goldbach', tag: 'primes' });
    expect(withOr.typed).toBe('riemann OR goldbach');
    expect(withOr.q).toBe('(riemann OR goldbach) tag:primes');
    expect(kinds(withOr.q)).toEqual({ kind: 'and', items: ['or', 'tag'] });
    // Nothing added, nothing wrapped.
    expect(homeQuery({ q: 'riemann OR goldbach' }).q).toBe('riemann OR goldbach');
  });
});
