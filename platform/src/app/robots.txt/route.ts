import { robotsTxt } from '@/lib/crawlers';
import { siteOrigin } from '@/server/site';

export const dynamic = 'force-dynamic';

/**
 * What crawlers may read, and where the sitemap is (#450). Cloudflare's managed `robots.txt`, when it is on, adds its
 * content signals above this. Served to anyone alike, so it may be cached in public (`server/session-cache.ts`).
 */
export function GET(request: Request): Response {
  const origin = siteOrigin() ?? new URL(request.url).origin;
  return new Response(robotsTxt(origin), {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
}
