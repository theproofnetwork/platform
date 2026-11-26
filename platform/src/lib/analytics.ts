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
