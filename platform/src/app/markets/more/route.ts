import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { viewerFromHeaders } from '@/server/auth';
import { cardsFor } from '@/server/cards';
import { homeQuery, mainListFilter, PAGE } from '@/server/home-list';
import { listMarkets } from '@/server/views';

export const dynamic = 'force-dynamic';

/**
 * The next page of the home page's main list, for its "Load more" button (#243, #289, #330): `?cursor=` from the page before,
 * with the list's `q`, `status` and `sort`. The rows as JSON (each problem's card), so the browser appends them
 * without the page being rendered again. Not part of `/api/v1`: the page's own, read with the visitor's cookie.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const sp = Object.fromEntries(url.searchParams);
  const cursor = sp.cursor?.slice(0, 200);
  if (!cursor) return NextResponse.json({ items: [], nextCursor: null }, { headers: { 'Cache-Control': 'no-store' } });
  const reqHeaders = await headers();
  const me = (await viewerFromHeaders(reqHeaders))?.account.id;
  const { filter } = await mainListFilter(homeQuery(sp), me, true, reqHeaders);
  const page = await listMarkets({ ...filter, summary: true, cursor, limit: PAGE });
  const cards = new Map((await cardsFor(page.items)).map((c) => [c.focus, c]));
  const items = page.items.flatMap((m) => {
    const card = cards.get(m.id);
    return card ? [{ id: m.id, card, creatorBanned: m.creatorBanned || m.challenge.creatorBanned }] : [];
  });
  return NextResponse.json({ items, nextCursor: page.nextCursor }, { headers: { 'Cache-Control': 'no-store' } });
}
