/**
 * The first `count` pages of a list, fetched again in a row from the first, each
 * from the cursor of the one before: what a poll replaces the pages on screen
 * with. Keeping later pages from an earlier fetch would leave a gap where items
 * moved between pages (a new comment pushes one off page 1; by most replies,
 * any page can shift), and an item in the gap would vanish until a reload.
 * Null if a fetch fails, so the pages on screen stay. Pure and client-safe.
 */
export async function refetchPages<P extends { nextCursor: string | null }>(
  fetchPage: (cursor: string | undefined) => Promise<P | null>,
  count: number,
): Promise<P[] | null> {
  const pages: P[] = [];
  let cursor: string | undefined;
  while (pages.length < Math.max(count, 1)) {
    const page = await fetchPage(cursor);
    if (!page) return null;
    pages.push(page);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return pages;
}
