import { problemPath, profilePath } from './links';

/**
 * The site's pages for problems, markets, comments, trades and users: one place
 * that knows their paths, for the pages, the API's `url` fields and link
 * recording (`lib/market-links.ts`). Pure and client-safe. A market has no page
 * of its own: its path is its problem's with the market picked
 * (`lib/links.ts`), and `/markets/<slug>` redirects there.
 */

export { problemPath };
export const marketPath = (problemSlug: string, marketSlug: string) => problemPath(problemSlug, marketSlug);
export const commentPath = (id: string) => `/comments/${id}`;
/** A comment's anchor on its problem's page (issue #37). */
export const commentAnchor = (id: string) => `comment-${id}`;
/**
 * Where a comment's page (`/comments/<id>`, its canonical URL) sends a person:
 * its problem's page with the comment's thread loaded and the comment highlighted.
 */
export const commentOnProblemPath = (problemSlug: string, id: string) =>
  `${problemPath(problemSlug)}?comment=${id}#${commentAnchor(id)}`;
export const tradePath = (id: string) => `/trades/${id}`;
export const userPath = profilePath;

/** A person's handle, as `accounts.handleFrom` makes them (house accounts' differ, and have no page). */
export const HANDLE = /^[a-z0-9-]{1,100}$/;

/**
 * The handle a user page's path segment names, or null if it names none: decoded
 * once if it is still encoded (a handle never holds a `%`, so decoding one that
 * was decoded already changes nothing).
 */
export function handleOfSegment(segment: string): string | null {
  let handle: string;
  try {
    handle = decodeURIComponent(segment);
  } catch {
    return null;
  }
  return HANDLE.test(handle) ? handle : null;
}

/** A market's or a problem's slug, as `engine.createMarket` and `server/problems.ts` make them. */
export const MARKET_SLUG = /^[a-z0-9][a-z0-9-]{0,59}$/;
/** An id, as Postgres writes a UUID. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What a link to a page of the site points at: a problem (by slug or id), a
 * market (by slug or id, its page or trades page), a comment or a trade.
 */
export type PageRef = { kind: 'problem' | 'market'; ref: string } | { kind: 'comment' | 'trade'; id: string };

/**
 * The problem, market, comment or trade a path is the page of, or null for any
 * other path. Ids in either case, as the pages take them, come back in lower
 * case. A problem's page with a market picked (`?market=`) is the problem's.
 */
export function pageOfPath(pathname: string): PageRef | null {
  const page = /^\/problems\/([^/]+)\/?$/.exec(pathname) ?? /^\/markets\/([^/]+)(?:\/trades)?\/?$/.exec(pathname);
  if (page) {
    const ref = UUID.test(page[1].toLowerCase()) ? page[1].toLowerCase() : page[1];
    if (MARKET_SLUG.test(ref)) return { kind: page[0].startsWith('/problems/') ? 'problem' : 'market', ref };
  }
  const other = /^\/(comments|trades)\/([^/]+)\/?$/.exec(pathname);
  const id = other?.[2].toLowerCase();
  if (other && id && UUID.test(id)) return { kind: other[1] === 'comments' ? 'comment' : 'trade', id };
  return null;
}
