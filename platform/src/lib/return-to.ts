/**
 * Where sign-in and email confirmation send a person back to: the
 * page they were on. Carried as `?next=` and as Better Auth's
 * `callbackURL`, so it is attacker-chosen and must stay on this site — a
 * same-origin path, never `//host` or `/\host` (both are other hosts to a
 * browser), and never an auth page, which would loop.
 */

/** Where every mail's link and every typed code land: it asks for what the account lacks, then goes on. */
export const VERIFY_EMAIL = '/verify-email';

/** The pages that sign in or sign up: never a place to return to, which would loop. */
export const AUTH_PAGES = ['/sign-in', '/sign-up', VERIFY_EMAIL, '/set-password'];

export function safeReturnTo(raw: string | string[] | null | undefined): string {
  const path = Array.isArray(raw) ? raw[0] : raw;
  if (!path || path.length > 2000) return '/';
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) return '/';
  // Control characters and whitespace (a tab or newline can turn `/\t/host` into `//host`).
  if (/[\u0000- \u007f\\]/.test(path)) return '/';
  const pathname = path.split(/[?#]/, 1)[0];
  if (AUTH_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return '/';
  return path;
}

/** An auth page, returning to `returnTo` afterwards. */
export function authHref(
  page: '/sign-in' | '/sign-up' | typeof VERIFY_EMAIL,
  returnTo: string,
  extra: Record<string, string> = {},
): string {
  const params = new URLSearchParams(extra);
  const next = safeReturnTo(returnTo);
  if (next !== '/') params.set('next', next);
  const qs = params.toString();
  return qs ? `${page}?${qs}` : page;
}

/**
 * Where a sign-in or sign-up link sends a person back to (#140's review):
 * the page it was clicked on, `pathAndQuery` (a location's `pathname +
 * search`), with `params` set in its query (or removed, for `null`). On an
 * auth page itself it is the `next` that page carries, so "Sign in" on the
 * sign-up page doesn't lose it. Always through `safeReturnTo`; a query
 * that would make it too long is dropped, keeping the path and `params`.
 */
export function returnHere(pathAndQuery: string, params: Record<string, string | null> = {}): string {
  const base = 'http://here.invalid';
  let url: URL;
  try {
    url = new URL(pathAndQuery, base);
  } catch {
    return '/';
  }
  if (url.origin !== base) return '/';
  const pathname = url.pathname;
  if (AUTH_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return safeReturnTo(url.searchParams.get('next'));
  }
  const withParams = (query: URLSearchParams) => {
    for (const [k, v] of Object.entries(params)) {
      if (v === null) query.delete(k);
      else query.set(k, v);
    }
    const qs = query.toString();
    return qs ? `${pathname}?${qs}` : pathname;
  };
  const full = withParams(new URLSearchParams(url.search));
  if (safeReturnTo(full) === full) return full;
  return safeReturnTo(withParams(new URLSearchParams()));
}
