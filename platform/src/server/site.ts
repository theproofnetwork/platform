/** This site's public origin, without a trailing slash, for links in mails and in agent sign-in answers. */
export function siteUrl(): string {
  const url = process.env.BETTER_AUTH_URL ?? process.env.APP_URL;
  if (!url) throw new Error('BETTER_AUTH_URL is not set');
  return url.replace(/\/+$/, '');
}

/**
 * The platform's own public origin, from `BETTER_AUTH_URL` (or `APP_URL`), or
 * null when unset: the base of every `url` the API returns (issue #18), and the
 * one host whose links in a text are recorded (`server/links.ts`).
 */
export function siteOrigin(): string | null {
  const configured = process.env.BETTER_AUTH_URL ?? process.env.APP_URL;
  if (!configured) return null;
  try {
    return new URL(configured).origin;
  } catch {
    return null;
  }
}

/** A page of the site (`lib/paths.ts`) as an absolute URL; only the path when no origin is configured. */
export function pageUrl(path: string): string {
  return `${siteOrigin() ?? ''}${path}`;
}
