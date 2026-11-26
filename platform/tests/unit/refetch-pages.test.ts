import { describe, expect, it } from 'vitest';
import { refetchPages } from '@/lib/refetch-pages';

/** A list served two at a time by offset, as `GET …/comments?sort=replies` pages. */
function server(items: string[]) {
  return async (cursor: string | undefined) => {
    const offset = cursor ? Number(cursor) : 0;
    const next = offset + 2 < items.length ? String(offset + 2) : null;
    return { items: items.slice(offset, offset + 2), nextCursor: next };
  };
}

describe('refetchPages: what a discussion poll shows', () => {
  it('loses no comment that moved between pages, where refreshing page 1 alone did', async () => {
    const before = ['a', 'b', 'c', 'd', 'e'];
    const loaded = [await server(before)(undefined), await server(before)('2')];
    // A reply moves e to the top: everything shifts down by one.
    const after = ['e', 'a', 'b', 'c', 'd'];
    const pageOneOnly = [await server(after)(undefined), ...loaded.slice(1)].flatMap((p) => p.items);
    expect(pageOneOnly).not.toContain('b');

    const fresh = await refetchPages(server(after), loaded.length);
    expect(fresh!.flatMap((p) => p.items)).toEqual(['e', 'a', 'b', 'c']);
  });

  it('stops at the last page, fetches at least one, and gives null when a fetch fails', async () => {
    expect((await refetchPages(server(['a', 'b', 'c']), 5))!.flatMap((p) => p.items)).toEqual(['a', 'b', 'c']);
    expect(await refetchPages(server(['a']), 0)).toHaveLength(1);
    let calls = 0;
    const failsSecond = async (cursor: string | undefined) =>
      ++calls === 2 ? null : { items: [cursor ?? 'first'], nextCursor: 'more' };
    expect(await refetchPages(failsSecond, 3)).toBeNull();
  });
});
