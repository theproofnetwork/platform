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
