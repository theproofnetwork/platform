import { GIF_HOSTS } from '@/lib/markdown';

/**
 * The security headers of every response the web Worker sends (issue #40):
 * a Content-Security-Policy with a fresh nonce per request, and the usual
 * others. Set in the Worker (`src/worker.ts`), since `next.config.ts`'s
 * `headers()` never reached pages on Workers (#48 found none).
 *
 * The policy is the second line of defence behind the Markdown renderer (no
 * raw HTML, safe links, GIFs from {@link GIF_HOSTS} only, KaTeX without
 * `trust`):
 *
 * - **Scripts** only from the site, or inline with this request's nonce. vinext
 *   puts the nonce on its own scripts when the *request* carries the policy
 *   (`vinext/dist/server/csp.js`), so the Worker sets it there too. No
 *   `'strict-dynamic'`: the analytics script is added from code without a
 *   nonce, so its origin is named instead.
 * - **Styles** from the site, plus inline: React's `style` attributes and
 *   KaTeX's layout need them, and a style can't run code.
 * - **Images** from the site, `data:` and the GIF hosts.
 * - Nothing may frame a page, set a `<base>`, or post a form elsewhere. The one exception is a response whose
 *   own policy says `frame-ancestors *`: the embed page (`/embed`, #220), which is made to sit in other sites.
 */

/** 128 random bits, base64. */
export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

/** The origin of an http(s) URL, or `null`: a bad setting must not break the policy. */
function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
}

export function contentSecurityPolicy(nonce: string, opts: { analyticsUrl?: string; uploadUrl?: string } = {}): string {
  if (!/^[A-Za-z0-9+/=]+$/.test(nonce)) throw new Error('a nonce is base64');
  const analytics = originOf(opts.analyticsUrl);
  const also = analytics ? ` ${analytics}` : '';
  // Only fetched from, never a script (issue #33).
  const upload = originOf(opts.uploadUrl);
  const uploads = upload && upload.startsWith('https:') ? ` ${upload}` : '';
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'${also}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: ${GIF_HOSTS.map((h) => `https://${h}`).join(' ')}`,
    "font-src 'self' data:",
    `connect-src 'self'${also}${uploads}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** The headers besides the policy, on every response. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  // Two years; the site is HTTPS only. Not `preload`: that is hard to take back.
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
  // For browsers without `frame-ancestors`.
  'X-Frame-Options': 'DENY',
};

/**
 * The request as the app sees it: carrying the policy, from which vinext reads
 * the nonce. Whatever policy the client sent is replaced, so a client can
 * never choose the nonce.
 */
export function withPolicyOnRequest(req: Request, csp: string): Request {
  const headers = new Headers(req.headers);
  headers.delete('content-security-policy-report-only');
  headers.set('content-security-policy', csp);
  return new Request(req, { headers });
}

/**
 * Whether a route's own policy lets any page frame it (`frame-ancestors *`): the embed (#220). Only that exact
 * wording; a policy that says nothing of framing, as `/docs` does, stays unframable.
 */
function framableByAnyone(policy: string | null): boolean {
  return policy !== null && /(^|;)\s*frame-ancestors\s+\*\s*(;|$)/.test(policy);
}

/**
 * The response with the headers set. A route's own policy (`/docs`) is kept: it knows what it loads. One that lets
 * any page frame it (`/embed`, #220) is not sent `X-Frame-Options: DENY` either, which would override it.
 */
export function withSecurityHeaders(res: Response, csp: string): Response {
  const out = new Response(res.body, res);
  if (!out.headers.has('content-security-policy')) out.headers.set('Content-Security-Policy', csp);
  const framable = framableByAnyone(out.headers.get('content-security-policy'));
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (name === 'X-Frame-Options' && framable) continue;
    if (!out.headers.has(name)) out.headers.set(name, value);
  }
  return out;
}
