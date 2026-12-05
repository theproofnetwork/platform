import { llmsTxt } from '@/lib/crawlers';
import { siteOrigin } from '@/server/site';

export const dynamic = 'force-dynamic';

/** The site for a language model, in llmstxt.org's shape (#450): what it is, the API's spec and the agent guide. */
export function GET(request: Request): Response {
  const origin = siteOrigin() ?? new URL(request.url).origin;
  return new Response(llmsTxt(origin), {
    headers: { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
}
