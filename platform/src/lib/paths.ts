import { numberOfRef } from './problem-numbers';
import { problemPath, problemSharePath, profilePath, type ProblemRef } from './links';

/**
 * The site's pages for problems, markets, comments, trades and users: one place
 * that knows their paths, for the pages, the API's `url` fields and link
 * recording (`lib/market-links.ts`). Pure and client-safe. A market has no page
 * of its own: its path is its problem's with the market picked
 * (`lib/links.ts`), and `/markets/<slug>` redirects there.
 */

export { problemPath, problemSharePath, type ProblemRef };
export const marketPath = (problem: ProblemRef, marketSlug: string) => problemPath(problem, marketSlug);
export const commentPath = (id: string) => `/comments/${id}`;
/** A comment's link preview image, and its size (Open Graph's, X's large card). */
export const commentImagePath = (id: string) => `/comments/${id}/image`;
export const COMMENT_IMAGE = { width: 1200, height: 630 } as const;
/** A comment's anchor on its problem's page (issue #37). */
export const commentAnchor = (id: string) => `comment-${id}`;
/**
 * Where a comment's page (`/comments/<id>`, its canonical URL) sends a person:
 * its problem's page with the comment's thread loaded and the comment highlighted.
 */
export const commentOnProblemPath = (problem: ProblemRef, id: string) =>
  `${problemPath(problem)}?comment=${id}#${commentAnchor(id)}`;
export const tradePath = (id: string) => `/trades/${id}`;
/** A submission's page, its permalink (issue #68). */
export const submissionPath = (id: string) => `/submissions/${id}`;
/** Where a problem's proofs are submitted and listed (issue #68). */
export const submitPath = (problem: ProblemRef) => `${problemPath(problem)}/submit`;
export const userPath = profilePath;
/** A market asked for while its challenge is checked (issue #72), and where markets are opened. */
export const createPath = '/create';
export const pendingMarketPath = (id: string) => `/create/${id}`;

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
 * What a link to a page of the site points at: a problem (by number, slug or id), a
 * market (by slug or id, its page or trades page), a comment or a trade.
 */
export type PageRef = { kind: 'problem' | 'market'; ref: string } | { kind: 'comment' | 'trade'; id: string };

/**
 * The problem, market, comment or trade a path is the page of, or null for any
 * other path. Ids in either case, as the pages take them, come back in lower
 * case. A problem's page with a market picked (`?market=`) is the problem's.
 */
export function pageOfPath(pathname: string): PageRef | null {
  const problem = /^\/(?:problems|p)\/([^/]+)\/?$/.exec(pathname);
  if (problem) {
    // A number (`123`, `P123`) comes back as its digits; a slug never looks like one (issue #38).
    const number = numberOfRef(problem[1]);
    if (number !== null) return { kind: 'problem', ref: String(number) };
  }
  const page = problem ?? /^\/markets\/([^/]+)(?:\/trades)?\/?$/.exec(pathname);
  if (page) {
    const ref = UUID.test(page[1].toLowerCase()) ? page[1].toLowerCase() : page[1];
    if (MARKET_SLUG.test(ref)) return { kind: page === problem ? 'problem' : 'market', ref };
  }
  const other = /^\/(comments|trades)\/([^/]+)\/?$/.exec(pathname);
  const id = other?.[2].toLowerCase();
  if (other && id && UUID.test(id)) return { kind: other[1] === 'comments' ? 'comment' : 'trade', id };
  return null;
}

/** A page's query again, for a redirect that keeps it: `?market=…&comment=…`, or nothing. */
export function queryString(query: Record<string, string | string[] | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) for (const one of [v].flat()) if (one !== undefined) q.append(k, one);
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** A verifier's page (issue #77): what it checks and everything it is pinned to. */
export const verifierPath = (slug: string) => `/verifiers/${encodeURIComponent(slug)}`;
