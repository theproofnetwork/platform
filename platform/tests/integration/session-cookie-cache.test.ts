/**
 * Issue #308: a signed-in page reads the session from Better Auth's signed copy in the cookie (`session_data`, a
 * minute), not from Postgres; the proxy renews the copy. `/api/v1` still reads the session from Postgres, and the
 * account (its ban, its admin flag) is always read from the database. Against a real Postgres.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPool } from '@/db';
import { session } from '@/db/auth-schema';
import { setAdmin } from '@/server/admins';
import { viewerFromHeaders } from '@/server/auth';
import { banAccount } from '@/server/bans';
import { SESSION_COOKIE_CACHE_SECONDS } from '@/server/better-auth';
import { renewSessionCookies, renewsOn } from '@/server/session-cache';
import { SEED_ACCOUNTS, upsertSeedAccount } from '../../scripts/seed-accounts';
import { api, authCall, cookieFrom, personWithToken } from './api-client';
import { asStaff, closePool, db, makeMarket, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(closePool);

/** The seed's `dev` account signed in with its password: the response sets the session and its copy. */
async function devSession() {
  const account = await upsertSeedAccount('dev', 'seed-password-long', db);
  const res = await authCall('POST', '/sign-in/email', {
    body: { email: SEED_ACCOUNTS.dev.email, password: 'seed-password-long' },
  });
  expect(res.status).toBe(200);
  const cookie = cookieFrom(res);
  expect(cookie).toContain('better-auth.session_data=');
  return { account, cookie };
}

/** The cookie as a browser sends it once the copy's minute is over: the session cookie alone. */
const withoutCopy = (cookie: string) =>
  cookie
    .split('; ')
    .filter((c) => !c.includes('session_data'))
    .join('; ');

/** Every statement sent to Postgres from now on, as text. */
function recordQueries(): string[] {
  const seen: string[] = [];
  const pool = getPool();
  const query = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  vi.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
    const q = args[0] as string | { text?: string };
    seen.push(typeof q === 'string' ? q : (q?.text ?? ''));
    return query(...args);
  }) as typeof pool.query);
  return seen;
}

const sessionReads = (queries: string[]) => queries.filter((q) => /from "session"/i.test(q));

/** Move the clock past the copy's lifetime (Better Auth checks it with `Date.now()`). */
function afterCopyExpires() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + (SESSION_COOKIE_CACHE_SECONDS + 1) * 1000);
}

const order = { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '10000000' };

async function banned(handle: string) {
  const admin = await personWithToken('admin');
  // Only an address at qedmarket.com can be an admin's (#335).
  await asStaff(admin.account);
  const by = await setAdmin(admin.account, true, db);
  await banAccount({ handle, reason: 'Malicious markets.', by }, db);
}

describe('the session cookie cache (#308)', () => {
  it('F-308-AC1: with a fresh session cookie, a page reads no session from Postgres', async () => {
    const { account, cookie } = await devSession();
    const queries = recordQueries();

    // The proxy has nothing to renew, and the page's viewer comes from the copy.
    expect(await renewSessionCookies(new Headers({ cookie }))).toBeNull();
    const viewer = await viewerFromHeaders(new Headers({ cookie }));
    expect(viewer?.account.id).toBe(account.id);
    expect(viewer?.email).toBe(SEED_ACCOUNTS.dev.email);
    expect(sessionReads(queries)).toEqual([]);
    // The account itself is still read from the database.
    expect(queries.some((q) => /from "accounts"/i.test(q))).toBe(true);

    // The check sees a session read when there is one: without the copy, the page reads the session from Postgres.
    expect((await viewerFromHeaders(new Headers({ cookie: withoutCopy(cookie) })))?.account.id).toBe(account.id);
    expect(sessionReads(queries).length).toBeGreaterThan(0);
  });

  it('I308: without a copy, the proxy reads the session once and renews it, for the browser and the page', async () => {
    const { account, cookie } = await devSession();
    const renewed = await renewSessionCookies(new Headers({ cookie: withoutCopy(cookie) }));
    expect(renewed).not.toBeNull();
    expect(renewed!.setCookie.some((c) => c.includes('better-auth.session_data='))).toBe(true);
    expect(renewed!.setCookie.find((c) => c.includes('session_data'))).toMatch(
      new RegExp(`Max-Age=${SESSION_COOKIE_CACHE_SECONDS}`, 'i'),
    );
    expect(renewed!.cookie).toContain('better-auth.session_data=');

    const queries = recordQueries();
    expect((await viewerFromHeaders(new Headers({ cookie: renewed!.cookie })))?.account.id).toBe(account.id);
    expect(sessionReads(queries)).toEqual([]);
  });

  it('I308: the proxy clears a session that has ended, so the page is signed out', async () => {
    const { cookie } = await devSession();
    await db.delete(session);
    const renewed = await renewSessionCookies(new Headers({ cookie: `${withoutCopy(cookie)}; other=1` }));
    expect(renewed?.cookie).toBe('other=1');
    expect(renewed?.setCookie.some((c) => /session_token=;/.test(c) && /Max-Age=0/i.test(c))).toBe(true);
    expect(await viewerFromHeaders(new Headers({ cookie: renewed!.cookie }))).toBeNull();
  });

  it('I308: only pages renew the copy, never the API or what may be cached in public', () => {
    for (const page of ['/', '/account', '/problems/two-plus-two', '/u/dev', '/markets/more', '/changelog']) {
      expect(renewsOn(page)).toBe(true);
    }
    // The changelog's feed (#221) is the same for everyone and cached in public.
    for (const other of [
      '/api/v1/me',
      '/api/auth/get-session',
      '/docs',
      '/agent.md',
      '/healthz',
      '/preview',
      '/changelog/feed.xml',
    ]) {
      expect(renewsOn(other)).toBe(false);
    }
    expect(renewsOn('/problems/two-plus-two/image')).toBe(false);
  });

  it('F-308-AC2: after the cookie’s lifetime, a revoked session or a banned account is no longer treated as signed in', async () => {
    // A revoked session: pages may show it for the copy's minute, the API refuses it at once.
    const { account, cookie } = await devSession();
    await db.delete(session).where(eq(session.userId, account.userId!));
    expect((await viewerFromHeaders(new Headers({ cookie })))?.account.id).toBe(account.id);
    expect((await api('GET', '/me', { cookie })).status).toBe(401);
    afterCopyExpires();
    expect(await viewerFromHeaders(new Headers({ cookie }))).toBeNull();
    expect(await viewerFromHeaders(new Headers({ cookie: withoutCopy(cookie) }))).toBeNull();
    vi.useRealTimers();

    // A banned account (#80: it may still read, never write) is seen as banned at once, copy or not, and after.
    const again = await devSession();
    await banned(account.handle);
    expect((await viewerFromHeaders(new Headers({ cookie: again.cookie })))?.account.bannedAt).not.toBeNull();
    expect((await api('GET', '/me', { cookie: again.cookie })).body.banned).toBe(true);
    afterCopyExpires();
    expect((await viewerFromHeaders(new Headers({ cookie: again.cookie })))?.account.bannedAt).not.toBeNull();
  });

  it('F-308-AC3: a banned account can’t place an order, even within the cookie’s lifetime', async () => {
    const { account, cookie } = await devSession();
    const market = await makeMarket(account.id, 'two-plus-two');
    expect((await api('POST', `/markets/${market.marketId}/orders`, { cookie, body: order })).status).toBe(201);

    await banned(account.handle);
    // Still within the copy's minute: the page is served from it...
    const queries = recordQueries();
    expect((await viewerFromHeaders(new Headers({ cookie })))?.account.bannedAt).not.toBeNull();
    expect(sessionReads(queries)).toEqual([]);
    // ...but the order is refused.
    const refused = await api('POST', `/markets/${market.marketId}/orders`, { cookie, body: order });
    expect(refused.status).toBe(403);
    expect(refused.body.error?.code).toBe('account_banned');
  });

  it('I308: a session revoked within the minute can’t write or use the admin scope', async () => {
    const { account, cookie } = await devSession();
    await asStaff(account);
    const admin = await setAdmin(account, true, db);
    // Admins don't open markets (#335): someone else does.
    const creator = await personWithToken('creator');
    const market = await makeMarket(creator.account.id, 'two-plus-two');
    expect((await api('GET', `/accounts/${admin.handle}/ban`, { cookie })).status).toBe(200);

    await db.delete(session).where(eq(session.userId, account.userId!));
    expect((await api('POST', `/markets/${market.marketId}/orders`, { cookie, body: order })).status).toBe(401);
    expect((await api('GET', `/accounts/${admin.handle}/ban`, { cookie })).status).toBe(401);
  });

  it('I308: taking the admin flag away shows on pages at once, within the minute', async () => {
    const { account, cookie } = await devSession();
    await asStaff(account);
    await setAdmin(account, true, db);
    expect((await viewerFromHeaders(new Headers({ cookie })))?.isAdmin).toBe(true);
    await setAdmin(account, false, db);
    expect((await viewerFromHeaders(new Headers({ cookie })))?.isAdmin).toBe(false);
  });
});
