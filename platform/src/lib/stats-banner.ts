/**
 * The banner of the site's numbers at the top of every page (#372): what a browser remembers, when it comes back after
 * it was closed, and how it takes turns. Pure and client-safe: the server reads the cookie (`StatsBanner`), the bar
 * writes it (`StatsBar`), and the rules between them are tested without either.
 */

/**
 * Set when the bar is closed: when, and which facts it was showing, so the server renders nothing while it is closed
 * and can tell later whether anything new is worth saying. The value of the first version was just `1`
 * ({@link parseClosedCookie} still reads it).
 */
export const STATS_BANNER_COOKIE = 'stats_banner_closed';

const DAY_MS = 86_400_000;

/** How long a closed bar stays closed whatever happens to the numbers, in days. */
export const STATS_BANNER_CLOSED_DAYS = 7;

/** How long the browser remembers that it was closed, in days: after this the bar comes back as if never closed. */
export const STATS_BANNER_FORGET_DAYS = 30;

/** Whether a `document.cookie` string holds the cookie of a closed bar: the `/stats` page offers to open it again. */
export function hasClosedCookie(cookies: string): boolean {
  return cookies.split(';').some((c) => c.trim().startsWith(`${STATS_BANNER_COOKIE}=`));
}

/** The `document.cookie` assignment that removes the cookie of a closed bar: the bar is shown again at once. */
export const REOPEN_COOKIE = `${STATS_BANNER_COOKIE}=; path=/; max-age=0; samesite=lax`;

/** How long one set of facts stays up before the next fades in, in milliseconds. */
export const STATS_BANNER_TURN_MS = 7_000;

/** How long the fade between two sets lasts, in milliseconds. */
export const STATS_BANNER_FADE_MS = 400;

/**
 * Facts that come and go by the moment (people on the site now): they are never a reason to bring a closed bar back,
 * or the bar would return with every busy hour.
 */
const VOLATILE = new Set(['liveVisitors']);

/** What a closed bar remembers: when it was closed (`null` when not known) and which facts it was showing. */
export interface BannerClosed {
  /** Milliseconds since the epoch; `null` for a cookie of the first version, which only said "closed". */
  closedAt: number | null;
  /** The facts shown, as {@link factToken} writes them; `null` when not known (the first version). */
  closedKeys: string[] | null;
}

/** A fact as the cookie names it: its number and its period, "volume-7d". */
export function factToken(h: { key: string; period: string }): string {
  return `${h.key}-${h.period}`;
}

/**
 * The value to store when the bar is closed at `now` while it showed the facts `tokens` ({@link factToken}):
 * "v2.<time in base 36>.<facts>", only letters, digits and the separators a cookie value allows. The facts are the
 * whole set, not only those on the page that was up, since closing the bar closes them all.
 */
export function closedCookieValue(now: number, tokens: readonly string[]): string {
  return `v2.${Math.max(0, Math.trunc(now)).toString(36)}.${[...new Set(tokens)].sort().join('+')}`;
}

/** What a cookie says, or `null` for none or one that cannot be read (taken as no cookie: the bar shows). */
export function parseClosedCookie(raw: string | undefined | null): BannerClosed | null {
  if (!raw) return null;
  // The first version: a week of "closed", no time and no facts.
  if (raw === '1') return { closedAt: null, closedKeys: null };
  const m = /^v2\.([0-9a-z]{1,12})\.([A-Za-z0-9+-]*)$/.exec(raw);
  if (!m) return null;
  const closedAt = Number.parseInt(m[1], 36);
  if (!Number.isFinite(closedAt)) return null;
  return { closedAt, closedKeys: m[2] === '' ? [] : m[2].split('+') };
}

/**
 * Whether a closed bar stays closed at `now` whatever the numbers say, so the server need not count them: a cookie of
 * the first version (which the browser drops after its week), or one made less than {@link STATS_BANNER_CLOSED_DAYS}
 * days ago. A time in the future is not believed: the bar is shown rather than held closed by a clock that was wrong.
 */
export function bannerHeldClosed(closed: BannerClosed | null, now: number = Date.now()): boolean {
  if (!closed) return false;
  if (closed.closedAt === null) return true;
  const age = now - closed.closedAt;
  return age >= 0 && age < STATS_BANNER_CLOSED_DAYS * DAY_MS;
}

/**
 * Whether the bar is shown: there is something to say, and
 * - it was never closed, or the browser has forgotten it ({@link STATS_BANNER_FORGET_DAYS} days), or
 * - it was closed at least {@link STATS_BANNER_CLOSED_DAYS} days ago and a fact is worth saying that it was not
 *   showing when it was closed.
 * Never within the week after it was closed, however good the numbers; never because of the same facts again, and
 * never because of a fact that is only true this moment ({@link VOLATILE}).
 */
export function shouldShowBanner(
  closed: BannerClosed | null,
  highlights: readonly { key: string; period: string }[],
  now: number = Date.now(),
): boolean {
  if (highlights.length === 0) return false;
  if (!closed) return true;
  if (closed.closedAt !== null && now < closed.closedAt) return true;
  if (bannerHeldClosed(closed, now)) return false;
  if (closed.closedAt === null || closed.closedKeys === null) return false;
  if (now - closed.closedAt >= STATS_BANNER_FORGET_DAYS * DAY_MS) return true;
  const seen = new Set(closed.closedKeys);
  return highlights.some((h) => !VOLATILE.has(h.key) && !seen.has(factToken(h)));
}
