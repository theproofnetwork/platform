import { afterEach, describe, expect, it, vi } from 'vitest';
import { bm25, documentText, fuse, searchTokens } from '@/lib/search-ranking';
import { parseSearch } from '@/lib/query';
import { semanticParts } from '@/lib/semantic-search';
import { checkedVector, embed, queryEmbedding, setSearchAI } from '@/server/embeddings';

const vector = () => Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));
afterEach(() => {
  setSearchAI(null);
  vi.useRealTimers();
});
describe('I26 retrieval building blocks', () => {
  it('I26-BM25: preserves math, negation and qualified-name tokens', () => {
    expect(searchTokens('Nat.Prime fooBar x ≤ 10 ∧ x != 0 not _zero')).toEqual([
      'nat',
      'prime',
      'foo',
      'bar',
      'x',
      '≤',
      '10',
      '∧',
      'x',
      '!=',
      '0',
      'not',
      'zero',
    ]);
  });
  it('I26-input: a long untrusted word cannot exceed the posting index limit', () => {
    expect(searchTokens('x'.repeat(10000) + ' prime')).toEqual(['prime']);
  });
  it('I26-BM25: uses corpus IDF, saturating term frequency and length normalization', () => {
    const expected = (Math.log(1 + 8.5 / 2.5) * (3 * 2.2)) / (3 + 1.2 * (0.25 + (0.75 * 20) / 10));
    expect(bm25(3, 2, 20, 10, 10)).toBeCloseTo(expected, 12);
    expect(bm25(1, 1, 10, 10, 10)).toBeGreaterThan(bm25(1, 9, 10, 10, 10));
    expect(bm25(1, 2, 5, 10, 10)).toBeGreaterThan(bm25(1, 2, 20, 10, 10));
    expect(bm25(0, 2, 20, 10, 10)).toBe(0);
  });
  it('I26-input: deterministic authored content retains the full statement', () => {
    const statement = 'x'.repeat(16000);
    const d = { title: 'Title', description: null, statement, params: { theorem: 'Nat.foo', module: 'Mathlib' } };
    expect(documentText(d)).toBe(documentText({ ...d, params: { module: 'Mathlib', theorem: 'Nat.foo' } }));
    expect(documentText(d)).toContain(statement);
  });
  it('I26-input: only free text is embedded; explicit operators keep their semantics', () => {
    const p = semanticParts(parseSearch('twin primes status:open -finite').node)!;
    expect(p.text).toBe('twin primes');
    expect(JSON.stringify(p.filters)).toContain('finite');
    for (const q of ['"twin primes"', 'prime OR square', '-(prime square)', 'status:open'])
      expect(semanticParts(parseSearch(q).node)).toBeNull();
  });
  it('I26-fusion: combines independent rankings with deterministic ties', () => {
    expect(fuse(['a', 'b'], ['b', 'c'])).toEqual(['b', 'a', 'c']);
  });
  it('I26-CF: documents and queries use the documented different inputs', async () => {
    const run = vi.fn().mockResolvedValue({ data: [vector()] });
    setSearchAI({ run });
    await embed('statement');
    await queryEmbedding('query');
    await queryEmbedding('query');
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][1]).toEqual({ documents: ['statement'] });
    expect(run.mock.calls[1][1].queries).toEqual(['query']);
  });
  it('I26-AC4: absent, malformed and timed-out AI all allow keyword fallback', async () => {
    expect(await queryEmbedding('x')).toBeNull();
    setSearchAI({ run: async () => ({ data: [[NaN]] }) });
    expect(await queryEmbedding('x')).toBeNull();
    vi.useFakeTimers();
    setSearchAI({ run: () => new Promise(() => {}) });
    const waiting = queryEmbedding('x');
    await vi.advanceTimersByTimeAsync(4001);
    expect(await waiting).toBeNull();
    expect(() => checkedVector(Array(1024).fill(0))).toThrow();
    expect(() => checkedVector(Array(1024).fill(Infinity))).toThrow();
  });
});
