import { cache } from 'react';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { accounts, type Account } from '@/db/schema';
import { ApiError } from './api/errors';
import { ensureAccountForUser } from './accounts';
import { getAuth } from './better-auth';
import { DEV_ACCOUNT_EMAIL, devLoginEnabled } from './dev-account';
import { consume, rateLimitConfig, rateLimitHeaders, type RateLimitResult } from './ratelimit';
import { verifyToken, type TokenScope } from './tokens';

/**
 * Resolve a request to an account. **The only place that does.** Ported from
 * acceptodds. Two credentials, both resolving to one trader row:
 *
 *  - `Authorization: Bearer px_live_…`: an API key, carrying its own scopes.
 *    This is how agents use the API;
 *  - the Better Auth session cookie: a signed-in person, who may `read` and
 *    `trade`, and `admin` only if their email is in `ADMIN_EMAILS`.
 *
 * A bearer token wins if both are sent. Routes ask for a principal and a
 * scope; they never read `Authorization` or a cookie themselves.
 */

export type AuthMethod = 'token' | 'session';

export interface Principal {
  account: Account;
  method: AuthMethod;
  scopes: readonly TokenScope[];
  /** The API key's id, or the session's. */
  credentialId: string;
  rateLimit: RateLimitResult | null;
}

export const SESSION_SCOPES: readonly TokenScope[] = ['read', 'trade'];

export function isAdminEmail(email: string): boolean {
  if (devLoginEnabled() && email.trim().toLowerCase() === DEV_ACCOUNT_EMAIL) return true;
  const list = (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(email.trim().toLowerCase());
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function bearer(req: Request): string | null | undefined {
  const header = req.headers.get('authorization');
  if (header === null) return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

async function limit(key: string, scopes: readonly TokenScope[]): Promise<RateLimitResult> {
  const rateLimit = await consume(key, rateLimitConfig(scopes.includes('admin')));
  if (!rateLimit.allowed) {
    throw new ApiError(
      429,
      'rate_limited',
      'too many requests for this credential',
      { retryAfterSeconds: rateLimit.retryAfterSeconds },
      rateLimitHeaders(rateLimit),
    );
  }
  return rateLimit;
}

/** A state-changing request authenticated by cookie must come from our own origin. */
function assertSameOrigin(req: Request): void {
  if (SAFE_METHODS.has(req.method)) return;
  const origin = req.headers.get('origin');
  const expected = new URL(process.env.BETTER_AUTH_URL ?? process.env.APP_URL ?? req.url).origin;
  if (origin !== expected) {
    throw new ApiError(403, 'forbidden', 'cross-origin request refused for a session-authenticated write');
  }
}

/**
 * `null` when the request carries no credentials at all. A credential that is
 * present but wrong is a 401, never a silent downgrade to anonymous: an agent
 * with a revoked token should find out on its first read, not its first trade.
 */
export async function authenticate(req: Request): Promise<Principal | null> {
  const token = bearer(req);
  if (token !== undefined) return authenticateToken(token);
  if (req.headers.get('cookie')) return authenticateSession(req);
  return null;
}

async function authenticateToken(token: string | null): Promise<Principal> {
  if (token === null) {
    throw new ApiError(401, 'unauthorized', 'Authorization must be "Bearer <token>"', undefined, {
      'WWW-Authenticate': 'Bearer',
    });
  }
  const verified = await verifyToken(token);
  if (!verified) {
    throw new ApiError(401, 'unauthorized', 'invalid or revoked token', undefined, {
      'WWW-Authenticate': 'Bearer error="invalid_token"',
    });
  }
  const [account] = await getDb().select().from(accounts).where(eq(accounts.userId, verified.userId));
  if (!account) throw new ApiError(401, 'unauthorized', 'token has no account');

  const rateLimit = await limit(`apikey:${verified.id}`, verified.scopes);
  return { account, method: 'token', scopes: verified.scopes, credentialId: verified.id, rateLimit };
}

async function authenticateSession(req: Request): Promise<Principal | null> {
  const session = await getAuth().api.getSession({ headers: req.headers });
  if (!session) return null;
  assertSameOrigin(req);
  const account = await ensureAccountForUser(session.user);
  const scopes: readonly TokenScope[] = isAdminEmail(session.user.email)
    ? [...SESSION_SCOPES, 'admin']
    : SESSION_SCOPES;
  const rateLimit = await limit(`user:${session.user.id}`, scopes);
  return { account, method: 'session', scopes, credentialId: session.session.id, rateLimit };
}

/** A principal holding `scope`, or a 401/403. */
export async function requireAuth(req: Request, scope: TokenScope): Promise<Principal> {
  const principal = await authenticate(req);
  if (!principal) {
    throw new ApiError(401, 'unauthorized', 'authentication required', undefined, { 'WWW-Authenticate': 'Bearer' });
  }
  requireScope(principal, scope);
  return principal;
}

export function requireScope(principal: Principal, scope: TokenScope): void {
  if (!principal.scopes.includes(scope)) {
    throw new ApiError(403, 'forbidden', `this credential lacks the "${scope}" scope`, {
      requiredScope: scope,
      scopes: [...principal.scopes],
    });
  }
}

/**
 * For endpoints that must never be reachable with a bearer token: minting a
 * token with a token would let a leaked token outlive its revocation.
 */
export async function requireSession(req: Request): Promise<Principal> {
  if (bearer(req) !== undefined) {
    throw new ApiError(403, 'session_required', 'this endpoint accepts a signed-in session only, never an API token');
  }
  const principal = await authenticate(req);
  if (!principal) throw new ApiError(401, 'unauthorized', 'sign in required');
  return principal;
}

/** The signed-in viewer of a server-rendered page, or `null`. Read-only: anything that writes goes through the API. */
export async function viewerFromHeaders(headers: Headers): Promise<Account | null> {
  const cookie = headers.get('cookie');
  return cookie ? viewerForCookie(cookie) : null;
}

const viewerForCookie = cache(async (cookie: string): Promise<Account | null> => {
  const session = await getAuth().api.getSession({ headers: new Headers({ cookie }) });
  return session ? ensureAccountForUser(session.user) : null;
});

export interface Viewer {
  account: Account;
  user: { name: string; email: string; image: string | null };
}

/** The signed-in person behind a server-rendered page, with their identity, or `null`. For the account page. */
export async function viewerWithUserFromHeaders(headers: Headers): Promise<Viewer | null> {
  const cookie = headers.get('cookie');
  if (!cookie) return null;
  const session = await getAuth().api.getSession({ headers: new Headers({ cookie }) });
  if (!session) return null;
  const { name, email, image } = session.user;
  return { account: await ensureAccountForUser(session.user), user: { name, email, image: image ?? null } };
}

/** Whether people can sign in on the web at all (a GitHub OAuth app is configured). */
export function webSignInEnabled(): boolean {
  return Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET);
}
