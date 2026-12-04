import { describe, expect, it, vi } from 'vitest';

/** #383: the problem's image takes the view and the market the share dialog chooses, and is cached under one key each. */

const keys: string[] = [];
vi.mock('@/server/og', async (original) => ({
  ...(await original<typeof import('@/server/og')>()),
  // The key the picture would be cached under; nothing is drawn.
  cachedPreview: async (_req: Request, path: string) => {
    keys.push(path);
    return new Response('png');
  },
  trackUnfurl: () => {},
}));

import { GET } from '@/app/problems/[slug]/image/route';

/** The cache key of the picture asked for with this query. */
async function keyOf(query: string, slug = '100'): Promise<string> {
  keys.length = 0;
  const res = await GET(new Request(`http://test.local/problems/${slug}/image${query}`), {
    params: Promise.resolve({ slug }),
  });
  expect(res.status).toBe(200);
  expect(keys).toHaveLength(1);
  return keys[0];
}

describe('the problem’s image and its options (#383)', () => {
  it('F-383-AC6: the plain image is cached under the problem’s own path, as before', async () => {
    expect(await keyOf('')).toBe('/problems/100');
    expect(await keyOf('', 'P%2F1')).toBe('/problems/P%2F1');
  });

  it('F-383-AC6: the view and the market are part of the key, in one canonical order', async () => {
    expect(await keyOf('?view=number')).toBe('/problems/100?view=number');
    expect(await keyOf('?view=timeline')).toBe('/problems/100?view=timeline');
    expect(await keyOf('?market=2027-06-30')).toBe('/problems/100?market=2027-06-30');
    // The same picture asked two ways is one copy.
    const a = await keyOf('?view=number&market=2027-06-30');
    expect(a).toBe('/problems/100?view=number&market=2027-06-30');
    expect(await keyOf('?market=2027-06-30&view=number')).toBe(a);
  });

  it('F-383-AC6: anything else in the query is dropped, so a query can’t make new copies', async () => {
    const a = await keyOf('?view=number&market=2027-06-30');
    expect(await keyOf('?view=number&market=2027-06-30&axes=1&theme=dark&x=1')).toBe(a);
    // A view or a date that is none is the default: the plain picture.
    expect(await keyOf('?view=bogus&market=soon')).toBe('/problems/100');
    expect(await keyOf('?view=probability')).toBe('/problems/100');
  });
});
