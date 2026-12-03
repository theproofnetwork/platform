import { embedHtml, embedQuery, EMBED_POLICY, parseEmbedOptions } from '@/lib/embed';
import { problemPath } from '@/lib/paths';
import { shortId } from '@/lib/problem-numbers';
import { plainTitle } from '@/lib/title-math';
import { cardsFor } from '@/server/cards';
import { background } from '@/server/runtime';
import { pageUrl, siteOrigin } from '@/server/site';
import { findProblem, presentProblem } from '@/server/views';

export const dynamic = 'force-dynamic';

/** How long a copy is served: a popular embed asks the database once a minute, not once a view (#220). */
const FRESH_S = 60;

type EdgeCache = {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, res: Response): Promise<void>;
};

/** The Workers cache of this data centre; none in Node (dev, tests), where every embed is drawn. */
function edgeCache(): EdgeCache | null {
  return (globalThis as { caches?: { default?: EdgeCache } }).caches?.default ?? null;
}

/** The headers of every embed: its own policy, which lets any page frame it, and no cookie. */
function embedHeaders(): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': EMBED_POLICY,
    'Cache-Control': `public, max-age=${FRESH_S}`,
    // The page is for framing: a search engine has no use for it.
    'X-Robots-Tag': 'noindex',
  };
}

/**
 * A problem's embeddable view (#220), read-only and public, for an `<iframe>`: `?view=probability|timeline|number`,
 * `market=<due date>`, `axes=1` (`lib/embed.ts`). It reads what the problem page's public API shows, takes no
 * session and sets no cookie, and any page may frame it (`EMBED_POLICY`; nothing else on the site may be framed).
 * Cached for a minute, by the options that mean something, so a query can't make a new copy.
 */
export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  let ref: string;
  try {
    ref = decodeURIComponent((await params).slug);
  } catch {
    return new Response('Not found', { status: 404 });
  }
  const options = parseEmbedOptions(new URL(req.url).searchParams);
  const cache = edgeCache();
  const origin = siteOrigin() ?? new URL(req.url).origin;
  const key = new Request(`${origin}/__embed/v1/problems/${encodeURIComponent(ref)}${embedQuery(options)}`);
  if (cache) {
    const hit = await cache.match(key).catch(() => undefined);
    if (hit) return hit;
  }

  const problem = await findProblem(ref);
  if (!problem) return new Response('Not found', { status: 404 });
  const now = new Date();
  const view = await presentProblem(problem);
  const card = view.markets.length > 0 ? (await cardsFor([view.markets[0]], now))[0] : null;
  const body = embedHtml({
    options,
    id: shortId(problem.number),
    title: plainTitle(view.question),
    href: pageUrl(problemPath(problem)),
    markets: card?.markets ?? [],
    now: now.getTime(),
  });

  const res = new Response(body, { headers: embedHeaders() });
  if (cache) background('embed cache', () => cache.put(key, res.clone()));
  return res;
}
