import { atomFeed } from '@/lib/changelog-feed';
import { CHANGELOG } from '@/lib/changelog-source';
import { siteOrigin } from '@/server/site';

export const dynamic = 'force-dynamic';

/**
 * The changelog as an Atom feed (#221). The links in it use the site's own address, read per request like the agent
 * guide's (`/agent.md`). Served to anyone alike, so it may be cached in public, and `server/session-cache.ts` leaves
 * it alone: a response that sets a session cookie must never be.
 */
export function GET(request: Request): Response {
  const origin = siteOrigin() ?? new URL(request.url).origin;
  return new Response(atomFeed(CHANGELOG, origin), {
    headers: {
      'content-type': 'application/atom+xml; charset=utf-8',
      'cache-control': 'public, max-age=300',
      'x-content-type-options': 'nosniff',
    },
  });
}
