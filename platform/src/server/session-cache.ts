import { getAuth } from './better-auth';

/**
 * The session cookie cache (issue #308). Better Auth keeps a signed copy of
 * the session in a second cookie (`session_data`), good for a minute
 * (`SESSION_COOKIE_CACHE_SECONDS`), and a page that finds it fresh reads the
 * session from it instead of from Postgres (`viewerFromHeaders`).
 *
 * Pages can't set cookies, so the copy is renewed here, by the proxy
 * (`src/proxy.ts`) before a page renders: a request with a session cookie but
 * no copy (the browser drops it after the minute) reads the session from
 * Postgres once, and the fresh copy goes both to the browser and into the
 * request the page sees. A session that has ended is cleared the same way,
 * so the page sees a signed-out visitor. Otherwise nothing is read.
 */

export interface RenewedSession {
  /** The request's `Cookie` header with the renewed (or cleared) cookies in it. */
  cookie: string;
  /** For the response, so the browser keeps them. */
  setCookie: string[];
}

/**
 * Whether a path is a page that may renew the copy. Not the API (`/api/v1`
 * reads the session from Postgres anyway, and `/api/auth` sets its own
 * cookies), and not what is served to anyone alike and may be cached in
 * public (`/docs`, `/agent.md`, the changelog's feed, the preview images, `/robots.txt`, `/sitemap.xml`, `/llms.txt`): a response that sets a
 * session cookie must never be.
 */
export function renewsOn(pathname: string): boolean {
  if (/^\/(api|_next|assets)\//.test(pathname)) return false;
  if (
    [
      '/healthz',
      '/docs',
      '/agent.md',
      '/changelog/feed.xml',
      '/preview',
      '/favicon.ico',
      '/icon.svg',
      '/robots.txt',
      '/sitemap.xml',
      '/llms.txt',
    ].includes(pathname)
  )
    return false;
  return !pathname.endsWith('/image');
}

function parseCookies(header: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    cookies.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  return cookies;
}

/** A Set-Cookie line's name and value, or a `null` value when it clears the cookie. */
function parseSetCookie(line: string): { name: string; value: string | null } | null {
  const [pair, ...attributes] = line.split(';');
  const at = pair.indexOf('=');
  if (at <= 0) return null;
  const name = pair.slice(0, at).trim();
  const value = pair.slice(at + 1).trim();
  const cleared = attributes.some((a) => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(a));
  return { name, value: cleared || value === '' ? null : value };
}

/**
 * The cookies to renew for a page request, or `null` when there is nothing
 * to do: no session cookie, or a copy of the session already there. Never
 * throws: if the read fails, the page reads the session itself, as before.
 */
export async function renewSessionCookies(headers: Headers): Promise<RenewedSession | null> {
  const cookieHeader = headers.get('cookie');
  if (!cookieHeader) return null;
  try {
    const auth = getAuth();
    const { authCookies } = await auth.$context;
    const cookies = parseCookies(cookieHeader);
    if (!cookies.has(authCookies.sessionToken.name)) return null;
    // A large copy is split into `name.0`, `name.1`, …
    const data = authCookies.sessionData.name;
    if (cookies.has(data) || cookies.has(`${data}.0`)) return null;

    const { headers: out } = await auth.api.getSession({ headers, returnHeaders: true });
    const setCookie = out.getSetCookie();
    if (setCookie.length === 0) return null;
    for (const line of setCookie) {
      const parsed = parseSetCookie(line);
      if (!parsed) continue;
      if (parsed.value === null) cookies.delete(parsed.name);
      else cookies.set(parsed.name, parsed.value);
    }
    const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    return { cookie, setCookie };
  } catch (err) {
    console.error('[session-cache] could not renew the session cookie', err);
    return null;
  }
}
