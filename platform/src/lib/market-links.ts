import type { Root } from 'mdast';
import { linkTargets, parseMarkdown, problemRefs } from './markdown-tree';
import { pageOfPath } from './paths';

/**
 * The pages a text links to (issue #18, `docs/ai-notes/search.md`): what a
 * comment or a challenge's description says it builds on. Pure and client-safe;
 * `server/links.ts` resolves them to problems and records the links.
 *
 * A link is one a reader can follow (`lib/markdown-tree.ts` `linkTargets`: the
 * target, never the text, and nothing in code), to an absolute URL on the
 * platform's own origin naming a problem's page, a market's page or its trades
 * page (by slug or by id), or a comment's or a trade's page, which
 * `server/links.ts` counts as a link to the problem it is on; with any query or
 * anchor. That is what the API's `url` fields and a comment's share icon copies.
 * A problem's short id in the text (`P123`, issue #38) is a link to it too, on
 * any origin.
 */

/** At most this many links are recorded per text; the rest are ignored. */
export const MAX_LINKS_PER_TEXT = 20;

/** The pages a text links to: problems by number (as digits), slug or id, markets by slug or id, comments and trades by id, each in order of first appearance. */
export interface LinkedPages {
  problems: string[];
  markets: string[];
  comments: string[];
  trades: string[];
}

/**
 * The problems, markets, comments and trades `markdown` links to on `origin` (the platform's,
 * `https://qedmarket.com`; scheme, host and port must all match), each once, at
 * most {@link MAX_LINKS_PER_TEXT} in all, the `P123` references first. Without an
 * origin, only those.
 */
export function linkedPages(markdown: string | Root, origin: string | null): LinkedPages {
  const found: LinkedPages = { problems: [], markets: [], comments: [], trades: [] };
  let tree: Root | null;
  try {
    tree = typeof markdown === 'string' ? parseMarkdown(markdown) : markdown;
  } catch {
    tree = null;
  }
  if (!tree) return found;
  let count = 0;
  for (const number of problemRefs(tree)) {
    if (count === MAX_LINKS_PER_TEXT) return found;
    found.problems.push(String(number));
    count += 1;
  }
  const site = origin ? parseUrl(origin)?.origin : undefined;
  if (!site || site === 'null') return found;
  for (const target of linkTargets(tree)) {
    if (count >= MAX_LINKS_PER_TEXT) break;
    const url = parseUrl(target);
    const page = url?.origin === site ? pageOfPath(url.pathname) : null;
    if (!page) continue;
    const lists = { problem: found.problems, market: found.markets, comment: found.comments, trade: found.trades };
    const list = lists[page.kind];
    const key = 'ref' in page ? page.ref : page.id;
    if (list.includes(key)) continue;
    list.push(key);
    count += 1;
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
