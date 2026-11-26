import { describe, expect, it } from 'vitest';
import { marketLabel, marketQuestion, problemQuestion } from '@/lib/market-kinds';

describe('market kinds', () => {
  const m = { dueAt: '2027-01-31T12:00:00.000Z' };

  it('give a solved_by market a shorthand and a question', () => {
    expect(marketLabel('solved_by', m)).toBe('by 31 Jan 2027');
    expect(marketQuestion('solved_by', 'Twin primes', m)).toBe('Twin primes solved by 31 Jan 2027?');
  });

  it('word a problem’s question by its markets’ kind, or fall back to the title', () => {
    expect(problemQuestion('Twin primes', ['solved_by', 'solved_by'])).toBe('Twin primes solved by …?');
    expect(problemQuestion('Twin primes', [])).toBe('Twin primes');
  });
});
