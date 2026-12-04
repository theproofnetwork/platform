/**
 * An institution's icon from its own website, kept in our database and served from our own origin: the shared constants
 * and the pure parts. `lib/favicon.ts` finds and vets the icon, `lib/institution-domain.ts` picks the site,
 * `server/favicon-fetch.ts` fetches, `server/institution-logos.ts` stores and refreshes, and
 * `app/institutions/[name]/logo/route.ts` serves.
 *
 * The icon is the institution's own mark, shown to identify it; an admin can block it (`PUT /admin/institution-logos/{name}`),
 * and the institution's page says where it came from and how to have it removed.
 */

/** How long a name with no icon is left alone before it is looked up again, in days. */
export const LOGO_NEGATIVE_DAYS = 30;
/** How long a kept icon is trusted before it is asked for again (with a conditional request), in days. */
export const LOGO_REFRESH_DAYS = 90;
/** The most institutions looked up in one run: the daily job, or `npm run institutions:logos`. */
export const LOGOS_PER_RUN = 20;
/** The pause between two requests of a run, in milliseconds. */
export const LOGO_PAUSE_MS = 500;
/** The longest a request may take, in milliseconds. */
export const LOGO_TIMEOUT_MS = 5_000;
/** The most redirects followed, each only to the same site. */
export const LOGO_MAX_REDIRECTS = 3;

/** What the fetcher calls itself when `LOGO_FETCH_USER_AGENT` is not set: a plain product token, no address, no link. */
export const DEFAULT_LOGO_USER_AGENT = 'qedmarket-logo-cache/1.0';

/** The setting's value as a `User-Agent`: printable ASCII, at most 200 characters, else the default. */
export function logoUserAgent(setting: string | undefined | null): string {
  const value = (setting ?? '').trim();
  return value !== '' && value.length <= 200 && /^[\x20-\x7e]+$/.test(value) ? value : DEFAULT_LOGO_USER_AGENT;
}

/** What an icon is served under: nothing runs, nothing loads, nothing frames it. The page shows it as an image anyway. */
export const LOGO_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** A validator for the icon as stored: it changes when the icon is replaced. */
export function logoEtag(fetchedAt: Date, length: number): string {
  return `"${fetchedAt.getTime().toString(36)}-${length.toString(36)}"`;
}

/**
 * The headers of an icon that is served: its own type, `nosniff`, a day in any cache and a week more while it is
 * refreshed, no script or load under any policy, and no use from another origin.
 */
export function logoHeaders(mime: string, length: number, etag: string): Headers {
  return new Headers({
    'Content-Type': mime,
    'Content-Length': String(length),
    'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': LOGO_CONTENT_SECURITY_POLICY,
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Disposition': 'inline',
    ETag: etag,
  });
}

/** The link an institution's page gives for having its icon removed or reported: the site's contact address. */
export function reportLogoHref(contactEmail: string, institution: string, domain: string): string {
  const subject = `Icon of ${institution} (${domain})`;
  return `mailto:${contactEmail}?subject=${encodeURIComponent(subject)}`;
}
