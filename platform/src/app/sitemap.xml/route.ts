import { sitemapXml } from '@/lib/crawlers';
import { siteOrigin } from '@/server/site';
import { sitemapProblems } from '@/server/sitemap';

export const dynamic = 'force-dynamic';

/** Every problem's page and the site's public pages, for search engines (#450). Named in `/robots.txt`. */
export async function GET(request: Request): Promise<Response> {
  const origin = siteOrigin() ?? new URL(request.url).origin;
  return new Response(sitemapXml(origin, await sitemapProblems()), {
    headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
}
