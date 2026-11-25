/**
 * The site's pages for markets, comments, trades and users: one place that knows
 * their paths, for the pages, the API's `url` fields and link recording
 * (`lib/market-links.ts`). Pure and client-safe.
 */

export const marketPath = (slug: string) => `/markets/${slug}`;
export const commentPath = (id: string) => `/comments/${id}`;
export const tradePath = (id: string) => `/trades/${id}`;
export const userPath = (handle: string) => `/users/${encodeURIComponent(handle)}`;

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

/** A market slug, as `engine.createMarket` makes them. */
export const MARKET_SLUG = /^[a-z0-9][a-z0-9-]{0,59}$/;
/** An id, as Postgres writes a UUID. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a link to a page of the site points at: a market (by slug or id, its page or trades page), a comment or a trade. */
export type PageRef = { kind: 'market'; ref: string } | { kind: 'comment' | 'trade'; id: string };

/**
 * The market, comment or trade a path is the page of, or null for any other path.
 * Ids in either case, as the pages take them, come back in lower case.
 */
export function pageOfPath(pathname: string): PageRef | null {
  const market = /^\/markets\/([^/]+)(?:\/trades)?\/?$/.exec(pathname);
  if (market) {
    const ref = UUID.test(market[1].toLowerCase()) ? market[1].toLowerCase() : market[1];
    if (MARKET_SLUG.test(ref)) return { kind: 'market', ref };
  }
  const other = /^\/(comments|trades)\/([^/]+)\/?$/.exec(pathname);
  const id = other?.[2].toLowerCase();
  if (other && id && UUID.test(id)) return { kind: other[1] === 'comments' ? 'comment' : 'trade', id };
  return null;
}
