import { cache } from 'react';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { accounts, type Account } from '@/db/schema';
import { ApiError } from './api/errors';
import { ensureAccountForUser } from './accounts';
import { requireNotBanned } from './bans';
import { getAuth } from './better-auth';
import { consume, rateLimitConfig, rateLimitHeaders, searchRateLimitConfig, type RateLimitResult } from './ratelimit';
import { verifyToken, type TokenScope } from './tokens';

/**
 * Resolve a request to an account. **The only place that does.** Ported from
 * acceptodds. Two credentials, both resolving to one trader row:
 *
 *  - `Authorization: Bearer px_live_…`: an API key, carrying its own scopes.
 *    This is how agents use the API;
 *  - the Better Auth session cookie: a signed-in person whose institutional
 *    address is confirmed, who may `read` and `trade`, and `admin` only if
 *    their account is an admin (`accounts.is_admin`, set by operators against
 *    the database with `npm run account:admin`).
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

/** The scopes of a signed-in session of `account`: `admin` too when the account is an admin. */
export function sessionScopes(account: Pick<Account, 'isAdmin'>): readonly TokenScope[] {
  return account.isAdmin ? [...SESSION_SCOPES, 'admin'] : SESSION_SCOPES;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function bearer(req: Request): string | null | undefined {
  const header = req.headers.get('authorization');
  if (header === null) return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

/**
 * Which of an account's buckets a request draws from. `search` is the trader
 * search (`GET /accounts?q=`, issue #70): typing a name sends a request per
 * pause, so it has its own, smaller bucket and never empties the one that
 * trades and transfers draw from (the review of #97).
 */
export type RateBucket = 'account' | 'search';

/**
 * One bucket per account, shared by its browser session and all its tokens
 * (F-002-AC6), so adding keys never multiplies the limit. A credential with the
 * `admin` scope draws from the account's larger admin bucket instead: the two
 * sizes can't share one row. The trader search draws from its own (`RateBucket`).
 */
async function limit(accountId: string, scopes: readonly TokenScope[], bucket: RateBucket): Promise<RateLimitResult> {
  const admin = scopes.includes('admin');
  const rateLimit =
    bucket === 'search'
      ? await consume(`account-search:${accountId}`, searchRateLimitConfig())
      : await consume(`${admin ? 'account-admin' : 'account'}:${accountId}`, rateLimitConfig(admin));
  if (!rateLimit.allowed) {
    throw new ApiError(
      429,
      'rate_limited',
      'too many requests for this account',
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
export async function authenticate(req: Request, bucket: RateBucket = 'account'): Promise<Principal | null> {
  const token = bearer(req);
  if (token !== undefined) return authenticateToken(token, bucket);
  if (req.headers.get('cookie')) return authenticateSession(req, bucket);
  return null;
}

async function authenticateToken(token: string | null, bucket: RateBucket): Promise<Principal> {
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
  // Asked to be deleted (#360): its keys are ended when it asks, this is the door that stays shut meanwhile.
  if (account.deletionRequestedAt || account.deletedAt)
    throw new ApiError(401, 'unauthorized', 'invalid or revoked token');

  const rateLimit = await limit(account.id, verified.scopes, bucket);
  return { account, method: 'token', scopes: verified.scopes, credentialId: verified.id, rateLimit };
}

/**
 * A session that may act: its address confirmed. Better Auth refuses sign-in
 * before that; this makes sure an unconfirmed user never reaches an account
 * or its grant either.
 */
function usable(user: { emailVerified: boolean }): boolean {
  return user.emailVerified;
}

/**
 * Always from Postgres, never from the session's copy in the cookie (#308):
 * `/api/v1` is where everything is written, so a session ended elsewhere or
 * revoked by an admin can't trade, comment or use the `admin` scope for the
 * cookie's minute. The account, with its ban and admin flag, is read afresh
 * too (`ensureAccountForUser`).
 */
async function authenticateSession(req: Request, bucket: RateBucket): Promise<Principal | null> {
  const session = await getAuth().api.getSession({ headers: req.headers, query: { disableCookieCache: true } });
  if (!session || !usable(session.user)) return null;
  assertSameOrigin(req);
  const account = await ensureAccountForUser(session.user);
  // Asked to be deleted (#360): disabled until signing in again cancels it. No such session is left after the
  // request; this covers one made between, and the cookie's minute.
  if (account.deletionRequestedAt || account.deletedAt) return null;
  const scopes = sessionScopes(account);
  const rateLimit = await limit(account.id, scopes, bucket);
  return { account, method: 'session', scopes, credentialId: session.session.id, rateLimit };
}

/**
 * A principal holding `scope`, or a 401/403. Anything beyond `read` writes,
 * so a banned account is refused it (`account_banned`, issue #80), whatever
 * its credential's scopes, except where `allowBanned` says the write is one a
 * banned person must still be able to make: agreeing to the terms of use
 * (`POST /me/terms`, #103), which publishes and trades nothing.
 */
export async function requireAuth(
  req: Request,
  scope: TokenScope,
  { allowBanned = false, bucket = 'account' }: { allowBanned?: boolean; bucket?: RateBucket } = {},
): Promise<Principal> {
  const principal = await authenticate(req, bucket);
  if (!principal) {
    throw new ApiError(401, 'unauthorized', 'authentication required', undefined, { 'WWW-Authenticate': 'Bearer' });
  }
  requireScope(principal, scope);
  if (scope !== 'read' && !allowBanned) requireNotBanned(principal.account);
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
 * token with a token would let a leaked token outlive its revocation. Each
 * of them writes, so a banned account is refused, as by `requireAuth`, unless `allowBanned` says it is one a banned
 * person must still be able to make: deleting their own account (#360).
 */
export async function requireSession(
  req: Request,
  { allowBanned = false }: { allowBanned?: boolean } = {},
): Promise<Principal> {
  if (bearer(req) !== undefined) {
    throw new ApiError(403, 'session_required', 'this endpoint accepts a signed-in session only, never an API token');
  }
  const principal = await authenticate(req);
  if (!principal) throw new ApiError(401, 'unauthorized', 'sign in required');
  if (!allowBanned) requireNotBanned(principal.account);
  return principal;
}

/** A page's signed-in viewer. `needsName`: no name yet (an account made by email sign-up or a sign-in link). */
export interface Viewer {
  account: Account;
  email: string;
  isAdmin: boolean;
  needsName: boolean;
}

/**
 * The signed-in viewer of a server-rendered page, or `null`. Read-only: anything that writes goes through the API.
 *
 * The session comes from its signed copy in the cookie while that is fresh (a minute, #308), so a page asks Postgres
 * only for the account; `server/session-cache.ts` renews the copy. The account is read from the database every time,
 * so a ban or a change of `is_admin` shows at once; a session ended elsewhere, within the minute.
 */
export async function viewerFromHeaders(headers: Headers): Promise<Viewer | null> {
  const cookie = headers.get('cookie');
  return cookie ? viewerForCookie(cookie) : null;
}

const viewerForCookie = cache(async (cookie: string): Promise<Viewer | null> => {
  const session = await getAuth().api.getSession({ headers: new Headers({ cookie }) });
  if (!session || !usable(session.user)) return null;
  const account = await ensureAccountForUser(session.user);
  // Disabled while a deletion waits (#360); the signed copy in the cookie lasts a minute, this does not.
  if (account.deletionRequestedAt || account.deletedAt) return null;
  return {
    account,
    email: session.user.email,
    isAdmin: account.isAdmin,
    needsName: !session.user.name.trim(),
  };
});
