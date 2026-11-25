/**
 * The site's pages for markets, comments, trades and users: one place that knows
 * their paths, for the pages, the API's `url` fields and link recording
 * (`lib/market-links.ts`). Pure and client-safe.
 */

export const marketPath = (slug: string) => `/markets/${slug}`;
export const commentPath = (id: string) => `/comments/${id}`;
export const tradePath = (id: string) => `/trades/${id}`;
export const userPath = (handle: string) => `/users/${encodeURIComponent(handle)}`;

/** A market slug, as `engine.createMarket` makes them. */
export const MARKET_SLUG = /^[a-z0-9][a-z0-9-]{0,59}$/;
/** An id, as Postgres writes a UUID. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a link to a page of the site points at: a market (by slug or id, its page or trades page), a comment or a trade. */
export type PageRef = { kind: 'market'; ref: string } | { kind: 'comment' | 'trade'; id: string };

/** The market, comment or trade a path is the page of, or null for any other path. */
export function pageOfPath(pathname: string): PageRef | null {
  const market = /^\/markets\/([^/]+)(?:\/trades)?\/?$/.exec(pathname);
  if (market && MARKET_SLUG.test(market[1])) return { kind: 'market', ref: market[1] };
  const other = /^\/(comments|trades)\/([^/]+)\/?$/.exec(pathname);
  if (other && UUID.test(other[2])) return { kind: other[1] === 'comments' ? 'comment' : 'trade', id: other[2] };
  return null;
}
