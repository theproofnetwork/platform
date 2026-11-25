import { pageOfPath } from './paths';

/**
 * The markets a text links to (issue #18, `docs/ai-notes/search.md`): what a
 * comment or a challenge's description says it builds on. Pure and client-safe;
 * `server/links.ts` resolves the slugs and records the links.
 *
 * A link is an absolute URL on the platform's own origin naming a market's
 * page or its trades page (by slug or by id), or a comment's or a trade's
 * page, which `server/links.ts` counts as a link to the market it is on; with
 * any query or anchor. That is what the API's `url` fields and a comment's
 * "copy link" give, and what `components/Markdown.tsx` renders as a link (it drops
 * relative ones, `lib/markdown.ts` `safeUrl`). Nothing inside code counts: a
 * URL in a code span or block is an example, not a reference.
 */

/** At most this many links are recorded per text; the rest are ignored. */
export const MAX_LINKS_PER_TEXT = 20;

/** The text without fenced code blocks and code spans. */
function withoutCode(markdown: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split('\n')) {
    const opener = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null && opener) {
      fence = opener;
    } else if (fence !== null) {
      if (opener && opener[0] === fence[0] && opener.length >= fence.length && line.trim() === opener) fence = null;
    } else {
      kept.push(line);
    }
  }
  return kept.join('\n').replace(/(`+)[^`]*?\1/g, ' ');
}

/**
 * An absolute URL, up to whitespace, a quote, a bracket or an angle bracket,
 * and not inside a word; Markdown emphasis right before it (`_`, `*`, `~`) is
 * not part of the word.
 */
const ABSOLUTE_URL = /(?<![A-Za-z0-9])https?:\/\/[^\s<>"'`()[\]]+/gi;

/** The pages a text links to: markets by slug or id, comments and trades by id, each in order of first appearance. */
export interface LinkedPages {
  markets: string[];
  comments: string[];
  trades: string[];
}

/**
 * The markets, comments and trades `markdown` links to on `origin` (the platform's,
 * `https://qedmarket.com`), each once, at most {@link MAX_LINKS_PER_TEXT} in
 * all. None without an origin.
 */
export function linkedPages(markdown: string, origin: string | null): LinkedPages {
  const found: LinkedPages = { markets: [], comments: [], trades: [] };
  const host = origin ? parseUrl(origin)?.host : undefined;
  if (!host) return found;
  let count = 0;
  for (const m of withoutCode(markdown).matchAll(ABSOLUTE_URL)) {
    // Sentence punctuation or emphasis (`**url**`) right after a URL is not part of it.
    const url = parseUrl(m[0].replace(/[.,;:!?*_~]+$/, ''));
    const page = url?.host === host ? pageOfPath(url.pathname) : null;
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
