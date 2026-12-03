import { NextResponse, type NextRequest } from 'next/server';
import { renewSessionCookies, renewsOn } from '@/server/session-cache';

/**
 * Before a page renders: renew the signed copy of the session in the cookie
 * when the browser no longer has one (issue #308, `server/session-cache.ts`),
 * so the page, and the pages after it for a minute, read no session from
 * Postgres.
 */
export async function proxy(req: NextRequest): Promise<NextResponse> {
  if (!renewsOn(req.nextUrl.pathname)) return NextResponse.next();
  const renewed = await renewSessionCookies(req.headers);
  if (!renewed) return NextResponse.next();
  const headers = new Headers(req.headers);
  if (renewed.cookie) headers.set('cookie', renewed.cookie);
  else headers.delete('cookie');
  const res = NextResponse.next({ request: { headers } });
  for (const line of renewed.setCookie) res.headers.append('set-cookie', line);
  return res;
}

export const config = { matcher: ['/((?!api/|_next/|assets/).*)'] };
