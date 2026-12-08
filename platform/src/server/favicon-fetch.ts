import { checkIcon, ICON_MAX_BYTES, iconCandidates, rankIcons, type IconMime } from '@/lib/favicon';
import { LOGO_MAX_REDIRECTS, LOGO_TIMEOUT_MS } from '@/lib/institution-logo';
import { registrableDomain } from '@/lib/institution-domain';
import { hostRefusal, isPublicIp, isSameSite } from '@/lib/ssrf';

/**
 * Fetching an institution's icon from its own website: the page's `<link rel="icon">` tags, or `/favicon.ico`. The server
 * asks a stranger's site for a file, so every request is held to rules (`guardedGet`) and every answer is vetted
 * (`lib/favicon.ts`) before it is kept.
 *
 * What a request may do: https only, the default port, no credentials; to `domain` or a name below it, also after a
 * redirect (at most {@link LOGO_MAX_REDIRECTS}). The one exception is the home page, which may redirect to another site
 * (uw.edu sends every visitor to www.washington.edu): that site is then the institution's too, for its icons. Never to an IP literal, `localhost` or an
 * internal-looking name; never to a name that resolves to a private, loopback, link-local, carrier-grade NAT or metadata
 * address, where the runtime can look a name up (`deps.resolve`, Node). It reads at most {@link ICON_MAX_BYTES} of an
 * answer, and gives up after {@link LOGO_TIMEOUT_MS}.
 *
 * What this cannot promise: the lookup and the connection are two steps, so a name that changes its answer between them
 * (DNS rebinding) is not caught by `resolve`. Cloudflare Workers cannot look a name up here; there the rules above that need
 * no lookup apply, and the platform's own fetch is what keeps a Worker off private networks (not verified here; see the
 * pull request). Run `npm run institutions:logos` only from a host whose network you trust.
 */

export interface FetchDeps {
  fetch: typeof fetch;
  /** The `User-Agent`: a plain product token (`DEFAULT_LOGO_USER_AGENT`), no personal detail. */
  userAgent: string;
  /** Looks a host name up. Left out where the runtime has no way to (Workers): only the name rules apply. */
  resolve?: (host: string) => Promise<string[]>;
  /** Waits before each request, so a run asks one site at a time and not too fast. */
  pace?: () => Promise<void>;
  timeoutMs?: number;
}

/** A request this module did not make because a rule forbids it; not a failure of the site. */
export class FetchRefused extends Error {}

export interface Got {
  status: number;
  /** The address the answer came from, after redirects. */
  url: string;
  contentType: string | null;
  etag: string | null;
  lastModified: string | null;
  bytes: Uint8Array;
  /** The answer was longer than `max`: only the first `max` bytes are here. */
  truncated: boolean;
}

/** The first `max` bytes of a response body. */
async function readCapped(res: Response, max: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.length > max) {
      chunks.push(value.subarray(0, max - total));
      total = max;
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return { bytes, truncated };
}

/** Throws {@link FetchRefused} unless `url` may be asked for: see the rules above. `sites`: null for any public one. */
async function allowed(url: URL, sites: readonly string[] | null, deps: FetchDeps): Promise<void> {
  if (url.protocol !== 'https:') throw new FetchRefused('not https');
  if (url.username || url.password) throw new FetchRefused('credentials in the address');
  if (url.port !== '') throw new FetchRefused('not the default port');
  const refusal = hostRefusal(url.hostname);
  if (refusal) throw new FetchRefused(refusal);
  if (sites && !sites.some((site) => isSameSite(url.hostname, site))) throw new FetchRefused('another site');
  if (deps.resolve) {
    const addresses = await deps.resolve(url.hostname);
    if (addresses.length === 0 || !addresses.every(isPublicIp)) throw new FetchRefused('not a public address');
  }
}

/**
 * One GET, held to the rules: redirects are followed by hand, each target checked as the first address was. A network
 * error, a timeout or an answer that is not what was asked for throws a plain `Error`; a rule that forbids the request
 * throws {@link FetchRefused}.
 */
export async function guardedGet(
  start: string,
  /** The sites it may ask: a domain each, and the names below it. `null`: any public site (only the home page). */
  sites: string | readonly string[] | null,
  deps: FetchDeps,
  options: { accept: string; max: number; ifNoneMatch?: string | null; ifModifiedSince?: string | null },
): Promise<Got> {
  let url = new URL(start);
  const allowedSites = typeof sites === 'string' ? [sites] : sites;
  for (let hop = 0; ; hop++) {
    await allowed(url, allowedSites, deps);
    await deps.pace?.();
    const headers: Record<string, string> = { 'User-Agent': deps.userAgent, Accept: options.accept };
    if (options.ifNoneMatch) headers['If-None-Match'] = options.ifNoneMatch;
    if (options.ifModifiedSince) headers['If-Modified-Since'] = options.ifModifiedSince;
    const res = await deps.fetch(url.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers,
      signal: AbortSignal.timeout(deps.timeoutMs ?? LOGO_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400 && res.status !== 304) {
      const location = res.headers.get('location');
      await res.body?.cancel();
      if (!location) throw new Error(`redirect without a location (${res.status})`);
      if (hop >= LOGO_MAX_REDIRECTS) throw new FetchRefused('too many redirects');
      url = new URL(location, url);
      continue;
    }
    const { bytes, truncated } = await readCapped(res, options.max);
    return {
      status: res.status,
      url: url.toString(),
      contentType: res.headers.get('content-type'),
      etag: res.headers.get('etag'),
      lastModified: res.headers.get('last-modified'),
      bytes,
      truncated,
    };
  }
}

/** An icon found and vetted: what to keep, and where it came from on the site. */
export interface FoundIcon {
  mime: IconMime;
  bytes: Uint8Array;
  /** The address of the icon on the institution's own site, after redirects. */
  sourceUrl: string;
  etag: string | null;
  lastModified: string | null;
}

/** `transient`: no site answered at all (a timeout, a network error), so nothing was learned: ask again soon. */
export type IconResult = { ok: true; icon: FoundIcon } | { ok: false; reason: string; transient: boolean };

/** How many candidates are tried for one site. */
const TRIES = 4;

const isHtml = (contentType: string | null) => /^(text\/html|application\/xhtml\+xml)\b/i.test(contentType ?? '');

/**
 * The icon of a site: its home page (`https://<domain>/`, else `https://www.<domain>/`) is read for icon links, the
 * best few are tried in order (an SVG, the largest raster of 32 to 512 px, an ICO last) and `/favicon.ico` is the last
 * resort. The first that passes `checkIcon` is the result; else why none did: every distinct reason in the order it
 * happened (at most three), so a declared icon that was refused is not hidden behind a 404 for the blind `/favicon.ico`.
 */
export async function discoverIcon(domain: string, deps: FetchDeps): Promise<IconResult> {
  let page: { url: string; html: string } | null = null;
  const reasons: string[] = [];
  let answered = false;
  const note = (reason: string) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  for (const start of [`https://${domain}/`, `https://www.${domain}/`]) {
    try {
      // The address is the institution's own; a redirect from it may go to another site (see above).
      const got = await guardedGet(start, null, deps, {
        accept: 'text/html,application/xhtml+xml',
        max: ICON_MAX_BYTES,
      });
      answered = true;
      if (got.status === 200 && isHtml(got.contentType)) {
        page = { url: got.url, html: new TextDecoder('utf-8').decode(got.bytes) };
        break;
      }
      note(`home page answered ${got.status}`);
    } catch (err) {
      note(err instanceof FetchRefused ? `refused: ${err.message}` : 'home page unreachable');
    }
  }
  const base = page?.url ?? `https://${domain}/`;
  // Where the home page ended up is the institution's site too: its icons may be on either.
  const pageHost = new URL(base).hostname;
  const sites = [domain, registrableDomain(pageHost) ?? pageHost];
  const wanted = rankIcons(page ? iconCandidates(page.html, page.url) : []).map((c) => c.url);
  const fallback = new URL('/favicon.ico', base).toString();
  const urls = [...wanted.filter((u) => u !== fallback), fallback].slice(0, TRIES);
  for (const url of urls) {
    try {
      const got = await guardedGet(url, sites, deps, { accept: 'image/*', max: ICON_MAX_BYTES });
      answered = true;
      if (got.status !== 200) {
        note(`icon answered ${got.status}`);
      } else if (got.truncated) {
        note('icon too large');
      } else {
        const verdict = checkIcon(got.bytes, got.contentType);
        if (verdict.ok) {
          const icon = {
            mime: verdict.mime,
            bytes: verdict.bytes,
            sourceUrl: got.url,
            etag: got.etag,
            lastModified: got.lastModified,
          };
          return { ok: true, icon };
        }
        note(verdict.reason);
      }
    } catch (err) {
      note(err instanceof FetchRefused ? `refused: ${err.message}` : 'icon unreachable');
    }
  }
  return { ok: false, reason: reasons.slice(0, 3).join('; '), transient: !answered };
}

export type Revalidation =
  | { kind: 'unchanged' }
  | { kind: 'changed'; icon: FoundIcon }
  /** The icon is no longer there or no longer passes the checks: it must not be served any more. */
  | { kind: 'gone'; reason: string }
  /** The site could not be asked: keep what is stored and ask again later. */
  | { kind: 'failed'; reason: string };

/**
 * Asks again for a kept icon, with the validators the site gave (`If-None-Match`, `If-Modified-Since`): a 304 leaves it as
 * it is. A new answer is vetted like the first one.
 */
export async function revalidateIcon(
  sourceUrl: string,
  domain: string,
  previous: { etag: string | null; lastModified: string | null },
  deps: FetchDeps,
  restrictToDomain = false,
): Promise<Revalidation> {
  try {
    // Discovered icons may be on the site to which the homepage redirects. Reviewed URLs stay on their configured host.
    const sourceHost = new URL(sourceUrl).hostname;
    const sites = restrictToDomain ? [domain] : [domain, registrableDomain(sourceHost) ?? sourceHost];
    const got = await guardedGet(sourceUrl, sites, deps, {
      accept: 'image/*',
      max: ICON_MAX_BYTES,
      ifNoneMatch: previous.etag,
      ifModifiedSince: previous.etag ? null : previous.lastModified,
    });
    if (got.status === 304) return { kind: 'unchanged' };
    if (got.status === 404 || got.status === 410) return { kind: 'gone', reason: `icon answered ${got.status}` };
    if (got.status !== 200) return { kind: 'failed', reason: `icon answered ${got.status}` };
    if (got.truncated) return { kind: 'gone', reason: 'icon too large' };
    const verdict = checkIcon(got.bytes, got.contentType);
    if (!verdict.ok) return { kind: 'gone', reason: verdict.reason };
    return {
      kind: 'changed',
      icon: {
        mime: verdict.mime,
        bytes: verdict.bytes,
        sourceUrl: got.url,
        etag: got.etag,
        lastModified: got.lastModified,
      },
    };
  } catch (err) {
    return err instanceof FetchRefused
      ? { kind: 'gone', reason: `refused: ${err.message}` }
      : { kind: 'failed', reason: 'unreachable' };
  }
}
