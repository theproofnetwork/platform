/**
 * Where a password-reset link lands (`app/set-password`): the address rides
 * along so the page can name the account and offer a new link.
 */
export function setPasswordPath(email: string): string {
  return `/set-password?${new URLSearchParams({ email })}`;
}

/**
 * Where a sign-in or confirmation link from a mail lands (`app/sign-in/link`):
 * a button, not the sign-in itself. Better Auth's `/magic-link/verify` spends
 * its one-time token on the first GET, and `/verify-email` confirms and signs
 * in whoever opens it first; institutional mail scanners (Safe Links,
 * Proofpoint, …) open every link in a mail before the person does, so a link
 * straight to either was "already used" by the time it was clicked (as
 * acceptodds learned). A password-reset link is safe as it is: its GET only
 * checks the token, and `/set-password` spends it by POST.
 */
export const SIGN_IN_LINK_PATH = '/sign-in/link';

/** The Better Auth routes a mailed link may open, by the landing page's `?to=`. */
export const MAIL_LINK_TARGETS = {
  'magic-link': {
    action: '/api/auth/magic-link/verify',
    query: ['token', 'callbackURL', 'newUserCallbackURL', 'errorCallbackURL'],
  },
  confirm: { action: '/api/auth/verify-email', query: ['token', 'callbackURL'] },
} as const;

export type MailLinkTarget = keyof typeof MAIL_LINK_TARGETS;

/** The link to mail, from the URL Better Auth built: same origin and query, on our landing page. */
export function mailLinkUrl(authUrl: string): string {
  const url = new URL(authUrl);
  const to = (Object.keys(MAIL_LINK_TARGETS) as MailLinkTarget[]).find(
    (k) => MAIL_LINK_TARGETS[k].action === url.pathname,
  );
  if (!to) throw new Error(`not a mailed auth link: ${url.pathname}`);
  url.searchParams.set('to', to);
  return `${url.origin}${SIGN_IN_LINK_PATH}${url.search}`;
}

/** What a problem's paths are made from: its number (issue #38) and its slug. */
export interface ProblemRef {
  number: number;
  slug: string;
}

/**
 * A problem's page, its canonical URL, with one of its markets picked in the
 * trade box: `/problems/<number>` (issue #38). A market has no page of its
 * own: `/markets/<slug>` redirects here, and so do `/problems/<slug>`,
 * `/p/<number>` and `/p/<slug>` (`app/p/[ref]`). Ben's answer on #38 was read
 * this way; to make another form canonical, change this and
 * {@link problemSharePath}, and the pages follow.
 */
export function problemPath(problem: ProblemRef, marketSlug?: string): string {
  const base = `/problems/${problem.number}`;
  return marketSlug ? `${base}?market=${encodeURIComponent(marketSlug)}` : base;
}

/** The short link to share a problem by: `/p/<slug>`, which redirects to {@link problemPath}. */
export function problemSharePath(problem: ProblemRef): string {
  return `/p/${encodeURIComponent(problem.slug)}`;
}

/** A person's or an agent's public profile. */
export function profilePath(handle: string): string {
  return `/u/${encodeURIComponent(handle)}`;
}

/** The platform's source, public on GitHub: linked from the footer and the home page's introduction (#366). */
export const REPOSITORY_URL = 'https://github.com/theproofnetwork/platform';
