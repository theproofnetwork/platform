import { describe, expect, it } from 'vitest';
import { homeQuery } from '@/server/home-list';

/** Issue #354: browsing the home page goes by volume; a search with words by best match. */
describe('the home page order (#354)', () => {
  it('F-354-AC2: by volume without a search, by best match with words', () => {
    expect(homeQuery({}).defaultSort).toBe('volume');
    expect(homeQuery({ q: 'twin primes' }).defaultSort).toBe('relevance');
    // The default isn't offered again in the menu.
    expect(homeQuery({}).sorts).not.toContain('volume');
    expect(homeQuery({ q: 'twin primes' }).sorts).toContain('volume');
  });
});
