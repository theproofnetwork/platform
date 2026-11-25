import type { Root } from 'mdast';
import { linkTargets } from './markdown-tree';
import { pageOfPath } from './paths';

/**
 * The markets a text links to (issue #18, `docs/ai-notes/search.md`): what a
 * comment or a challenge's description says it builds on. Pure and client-safe;
 * `server/links.ts` resolves the slugs and records the links.
 *
 * A link is one a reader can follow (`lib/markdown-tree.ts` `linkTargets`: the
 * target, never the text, and nothing in code), to an absolute URL on the
 * platform's own origin naming a market's page or its trades page (by slug or
 * by id), or a comment's or a trade's page, which `server/links.ts` counts as a
 * link to the market it is on; with any query or anchor. That is what the API's
 * `url` fields and a comment's "copy link" give.
 */

/** At most this many links are recorded per text; the rest are ignored. */
export const MAX_LINKS_PER_TEXT = 20;

/** The pages a text links to: markets by slug or id, comments and trades by id, each in order of first appearance. */
export interface LinkedPages {
  markets: string[];
  comments: string[];
  trades: string[];
}

/**
 * The markets, comments and trades `markdown` links to on `origin` (the platform's,
 * `https://qedmarket.com`; scheme, host and port must all match), each once, at
 * most {@link MAX_LINKS_PER_TEXT} in all. None without an origin.
 */
export function linkedPages(markdown: string | Root, origin: string | null): LinkedPages {
  const found: LinkedPages = { markets: [], comments: [], trades: [] };
  const site = origin ? parseUrl(origin)?.origin : undefined;
  if (!site || site === 'null') return found;
  let count = 0;
  for (const target of linkTargets(markdown)) {
    const url = parseUrl(target);
    const page = url?.origin === site ? pageOfPath(url.pathname) : null;
    if (!page) continue;
    const [list, key] =
      page.kind === 'market'
        ? [found.markets, page.ref]
        : [page.kind === 'comment' ? found.comments : found.trades, page.id];
    if (list.includes(key)) continue;
    list.push(key);
    count += 1;
    if (count === MAX_LINKS_PER_TEXT) break;
  }
  return found;
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
