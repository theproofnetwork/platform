import { headlineFromDocument, headlineTag } from '@/lib/headline';
import { tourFromDocument, tourTag } from '@/lib/tutorial';

/**
 * What page analytics may learn about a URL. Umami records the full page URL
 * and referrer of every hit, and a URL can carry things that are not ours to
 * hand on (a token, an email, a whole other URL in `?next=`). So a same-site
 * URL keeps its path and only the query parameters listed here, which are
 * browsing state, and never a hash; any other site's URL keeps only its origin
 * and path. Ported from acceptodds.
 *
 * An allowlist, not a blocklist: a parameter added later stays out of the
 * analytics until someone decides it belongs there.
 */

export const ANALYTICS_PARAMS: ReadonlySet<string> = new Set(['q', 'sort', 'status', 'page']);

/** `url` as analytics may record it; `origin` is this site's. Unparseable input becomes ''. */
export function analyticsUrl(url: string, origin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url, origin);
  } catch {
    return '';
  }
  parsed.hash = '';
  parsed.username = '';
  parsed.password = '';
  if (parsed.origin !== new URL(origin).origin) {
    parsed.search = '';
    return parsed.toString();
  }
  const kept = new URLSearchParams();
  for (const [key, value] of parsed.searchParams) {
    if (ANALYTICS_PARAMS.has(key)) kept.append(key, value);
  }
  parsed.search = kept.toString();
  return parsed.toString();
}

/** Longest error message sent; Umami keeps event strings up to 500 characters. */
export const ERROR_MESSAGE_MAX = 300;

const URL_IN_TEXT = /\bhttps?:\/\/[^\s'"<>()]+/g;
const EMAIL_IN_TEXT = /[^\s@'"<>()]+@[^\s@'"<>()]+\.[^\s@'"<>()]+/g;
const LONG_TOKEN = /\b[A-Za-z0-9_-]{32,}\b/g;

/**
 * An error message as analytics may record it: URLs in it go through
 * `analyticsUrl`, email addresses and long token-like strings are masked, and
 * the result is cut to `ERROR_MESSAGE_MAX` characters. A message is whatever
 * the code that threw put in it, so it is treated like a URL: possibly
 * carrying something that is not ours to hand on.
 */
export function analyticsErrorMessage(message: string, origin: string): string {
  const cleaned = message
    .replace(URL_IN_TEXT, (url) => analyticsUrl(url, origin) || '[url]')
    .replace(EMAIL_IN_TEXT, '[email]')
    .replace(LONG_TOKEN, '[token]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > ERROR_MESSAGE_MAX ? `${cleaned.slice(0, ERROR_MESSAGE_MAX - 1)}…` : cleaned;
}

/** A hit as the Umami tracker sends it: a page view, or an event (`name`, with its `data`). */
export type HitPayload = { url?: string; referrer?: string; tag?: string; name?: unknown; data?: unknown };

/**
 * A hit with the A/B arms kept in this browser's cookies (the headline's, `lib/headline.ts`, #171; the tour's,
 * `lib/tutorial.ts`, #194). Its `tag` is read from the cookies when it is sent, not when the tracker loaded, so a
 * first visit's first page view has it too. Umami keeps one tag per hit: the headline's while that test runs, else
 * the tour's. An event also carries the tour's arm in its data (`tour`), so the tour's arms can be compared by any
 * event (sign-up, the first trade, the tutorial's own) even while the headline test holds the tag.
 */
export function abTagged<P extends HitPayload>(payload: P, cookie: string): P & HitPayload {
  const headline = headlineFromDocument(cookie);
  const tour = tourFromDocument(cookie);
  const tag = headline ? headlineTag(headline) : tour ? tourTag(tour) : undefined;
  const out: P & HitPayload = { ...payload };
  if (tag) out.tag = tag;
  if (tour && typeof payload.name === 'string') {
    const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
    out.data = { ...data, tour };
  }
  return out;
}
