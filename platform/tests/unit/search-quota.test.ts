import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  budgetTokens,
  DOCUMENT_MAX_TOKENS,
  estimateTokens,
  QUERY_MAX_TOKENS,
  searchQuotas,
  truncateToTokens,
} from '@/server/search-quota';

afterEach(() => vi.unstubAllEnvs());

describe('F-26-AC3: token estimates and bounds', () => {
  it('counts digits and non-ASCII characters as a token each, other ASCII as a third', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abc')).toBe(1);
    expect(estimateTokens('abcd')).toBe(2);
    expect(estimateTokens('123')).toBe(3);
    expect(estimateTokens('∀ n : ℕ, n ≤ n')).toBe(3 + Math.ceil(11 / 3));
  });
  it('cuts to the longest prefix within the bound, by whole code points', () => {
    const query = 'x'.repeat(3 * QUERY_MAX_TOKENS + 10);
    expect(truncateToTokens(query, QUERY_MAX_TOKENS)).toHaveLength(3 * QUERY_MAX_TOKENS);
    const symbols = '𝔽'.repeat(DOCUMENT_MAX_TOKENS + 5);
    const cut = truncateToTokens(symbols, DOCUMENT_MAX_TOKENS);
    expect([...cut]).toHaveLength(DOCUMENT_MAX_TOKENS);
    expect(symbols.startsWith(cut)).toBe(true);
    expect(truncateToTokens('short', QUERY_MAX_TOKENS)).toBe('short');
  });
});

describe('F-26 quotas from the environment', () => {
  it('has #26’s defaults and refuses nonsense', () => {
    expect(searchQuotas()).toEqual({
      identityDaily: 1000,
      identityConcurrent: 2,
      siteDailyQueries: 10_000,
      siteDailyDocuments: 1000,
      siteConcurrent: 16,
      monthlyBudgetUsd: 3,
    });
    expect(budgetTokens(searchQuotas())).toBe(250_000_000);
    vi.stubEnv('SEARCH_SITE_CONCURRENCY', '-1');
    expect(() => searchQuotas()).toThrow(/SEARCH_SITE_CONCURRENCY/);
    vi.stubEnv('SEARCH_SITE_CONCURRENCY', 'many');
    expect(() => searchQuotas()).toThrow(/SEARCH_SITE_CONCURRENCY/);
  });
});
