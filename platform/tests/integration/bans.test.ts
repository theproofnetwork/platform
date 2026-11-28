import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, comments, pendingMarkets, verifiers } from '@/db/schema';
import { issueAgentCode } from '@/server/agent-codes';
import { postComment } from '@/server/comments';
import { settlePendingMarkets } from '@/server/pending-markets';
import { mintToken } from '@/server/tokens';
import { SEED_ACCOUNTS, upsertSeedAccount } from '../../scripts/seed-accounts';
import { standInChecking } from '../../scripts/stand-in';
import { api, authCall, cookieFrom, personWithToken } from './api-client';
import { balanceOf, closePool, db, makeChallenge, makeMarket, makeVerifier, resetDatabase } from './helpers';

/**
 * Issue #80: admins ban accounts for malicious activity. A banned account can
 * read, but every write is refused with `account_banned`; an admin can lift
 * the ban. Its comments stay, marked, and its balance and positions are left
 * as they are.
 */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

async function setup() {
  const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
  const mallory = await personWithToken('mallory');
  const market = await makeMarket(mallory.account.id, 'two-plus-two');
  return { admin, mallory, market };
}

const ban = (token: string, handle: string, reason = 'Abusive comments.') =>
  api('POST', `/accounts/${handle}/ban`, { token, body: { reason } });

function expectBanned(res: { status: number; body: { error?: { code?: string } } }) {
  expect(res.status).toBe(403);
  expect(res.body.error?.code).toBe('account_banned');
}

/** A seed account's session, signed in with its password. */
async function sessionOf(who: 'dev' | 'admin') {
  const account = await upsertSeedAccount(who, 'seed-password-long', db);
  const res = await authCall('POST', '/sign-in/email', {
    body: { email: SEED_ACCOUNTS[who].email, password: 'seed-password-long' },
  });
  expect(res.status).toBe(200);
  return { account, cookie: cookieFrom(res) };
}

describe('banning accounts (issue #80)', () => {
  it('I80: an admin bans an account, with who, when and why on record', async () => {
    const { admin, mallory } = await setup();
    const res = await ban(admin.token, 'mallory', '  Posted illegal content.  ');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      handle: 'mallory',
      banned: true,
      bannedBy: 'admin',
      reason: 'Posted illegal content.',
    });
    expect(Date.now() - new Date(res.body.bannedAt).getTime()).toBeLessThan(60_000);
    const [row] = await db.select().from(accounts).where(eq(accounts.id, mallory.account.id));
    expect(row.bannedBy).toBe(admin.account.id);
    expect((await api('GET', '/accounts/mallory/ban', { token: admin.token })).body).toEqual(res.body);
    // Banning again records the new reason.
    expect((await ban(admin.token, 'mallory', 'Spam.')).body.reason).toBe('Spam.');
  });

  it('I80: non-admins can’t ban, see a ban or lift one', async () => {
    const { mallory } = await setup();
    const bob = await personWithToken('bob');
    for (const res of [
      await ban(bob.token, 'mallory'),
      await api('GET', '/accounts/mallory/ban', { token: bob.token }),
      await api('DELETE', '/accounts/mallory/ban', { token: bob.token }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
    expect((await api('POST', '/accounts/mallory/ban', { body: { reason: 'x' } })).status).toBe(401);
    // A signed-in person who isn't an admin: a session has no admin scope without ADMIN_EMAILS.
    process.env.ADMIN_EMAILS = '';
    const { cookie } = await sessionOf('dev');
    expect((await api('POST', '/accounts/mallory/ban', { cookie, body: { reason: 'x' } })).status).toBe(403);
    const [row] = await db.select().from(accounts).where(eq(accounts.id, mallory.account.id));
    expect(row.bannedAt).toBeNull();
  });

  it('I80: a ban needs a reason and a trader, and an admin can’t ban themselves', async () => {
    const { admin } = await setup();
    expect((await ban(admin.token, 'mallory', '   ')).status).toBe(400);
    expect((await ban(admin.token, 'mallory', 'x'.repeat(1001))).status).toBe(400);
    expect((await ban(admin.token, 'nobody')).status).toBe(404);
    const self = await ban(admin.token, 'admin');
    expect(self.status).toBe(400);
    expect(self.body.error.code).toBe('validation_error');
  });

  it('I80: a banned account’s API key is refused for every write', async () => {
    const { admin, mallory, market } = await setup();
    const problem = market.challenge.slug;
    const [comment] = await db
      .insert(comments)
      .values({ problemId: market.problemId, accountId: admin.account.id, body: 'hello' })
      .returning();
    await ban(admin.token, 'mallory');
    const t = mallory.token;
    const writes = [
      api('POST', `/markets/${market.marketId}/orders`, {
        token: t,
        body: { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '10000000' },
      }),
      api('POST', '/markets', { token: t, body: { challenge: problem, dueAt: inDays(60) } }),
      api('POST', '/markets', {
        token: t,
        body: {
          verifier: 'lean',
          dueAt: inDays(60),
          newChallenge: { title: 'x', locator: { repoUrl: 'https://github.com/example/c', commit: 'a'.repeat(40) } },
        },
      }),
      api('POST', `/markets/${market.marketId}/submissions`, {
        token: t,
        body: { locator: { repoUrl: 'https://github.com/example/s', commit: 'b'.repeat(40) } },
      }),
      api('POST', `/problems/${market.problemId}/comments`, { token: t, body: { body: 'spam' } }),
      api('POST', `/problems/${market.problemId}/comments`, { token: t, body: { body: 'spam', parentId: comment.id } }),
      api('PUT', `/comments/${comment.id}/reaction`, { token: t, body: { emoji: '👍' } }),
      api('DELETE', `/comments/${comment.id}/reaction`, { token: t }),
      api('PUT', `/problems/${market.problemId}/follow`, { token: t }),
      api('DELETE', `/problems/${market.problemId}/follow`, { token: t }),
      api('PUT', `/problems/${market.problemId}/tags`, { token: t, body: { tags: ['spam'] } }),
      api('PATCH', '/me', { token: t, body: { displayName: 'Buy cheap QED' } }),
      api('POST', '/verifiers', { token: t, body: {} }),
    ];
    for (const res of await Promise.all(writes)) expectBanned(res);
    const [row] = await db.select().from(accounts).where(eq(accounts.id, mallory.account.id));
    expect(row.displayName).toBe('mallory');
  });

  it('I80: a banned account can still read, and its balance and positions are left alone', async () => {
    const { admin, mallory, market } = await setup();
    const fill = await api('POST', `/markets/${market.marketId}/orders`, {
      token: mallory.token,
      body: { outcome: 'yes', sharesMicro: '5000000', maxCostMicro: '100000000' },
    });
    expect(fill.status).toBe(201);
    await postComment({ problemId: market.problemId, accountId: mallory.account.id, body: 'my take' }, db);
    const balance = await balanceOf(mallory.account.id);
    const positions = (await api('GET', '/me/positions', { token: mallory.token })).body;
    await ban(admin.token, 'mallory');

    const me = await api('GET', '/me', { token: mallory.token });
    expect(me.status).toBe(200);
    expect(me.body.banned).toBe(true);
    expect((await api('GET', '/me/positions', { token: mallory.token })).body).toEqual(positions);
    expect((await api('GET', `/markets/${market.marketId}`, { token: mallory.token })).status).toBe(200);
    expect((await api('GET', '/me/tokens', { token: mallory.token })).status).toBe(200);
    expect(await balanceOf(mallory.account.id)).toBe(balance);
    // A quote is a read.
    const quote = await api('POST', `/markets/${market.marketId}/quote`, {
      token: mallory.token,
      body: { outcome: 'yes', sharesMicro: '1000000' },
    });
    expect(quote.status).toBe(200);
  });

  it('I80: a banned account’s comments stay, marked as from a banned account', async () => {
    const { admin, mallory, market } = await setup();
    await postComment({ problemId: market.problemId, accountId: mallory.account.id, body: 'spam' }, db);
    await postComment({ problemId: market.problemId, accountId: admin.account.id, body: 'fine' }, db);
    await ban(admin.token, 'mallory');
    const list = await api('GET', `/problems/${market.problemId}/comments`);
    const byHandle = Object.fromEntries(
      list.body.comments.map((c: { author: { handle: string; banned: boolean } }) => [c.author.handle, c.author]),
    );
    expect(byHandle.mallory.banned).toBe(true);
    expect(byHandle.admin.banned).toBe(false);
    const feed = await api('GET', '/comments?author=mallory');
    expect(feed.body.items).toHaveLength(1);
    expect(feed.body.items[0].author.banned).toBe(true);
    const profile = await api('GET', '/accounts/mallory');
    expect(profile.body.banned).toBe(true);
    // The reason is for admins: not in public.
    expect(JSON.stringify(profile.body)).not.toContain('Abusive');
  });

  it('I80: a banned person’s session is refused for writes, minting keys included', async () => {
    process.env.ADMIN_EMAILS = SEED_ACCOUNTS.admin.email;
    const { account, cookie } = await sessionOf('dev');
    const market = await makeMarket(account.id, 'two-plus-two');
    const { cookie: adminCookie } = await sessionOf('admin');
    const banned = await api('POST', `/accounts/${account.handle}/ban`, {
      cookie: adminCookie,
      body: { reason: 'Malicious markets.' },
    });
    expect(banned.status).toBe(200);

    expect((await api('GET', '/me', { cookie })).body.banned).toBe(true);
    for (const res of [
      await api('POST', `/markets/${market.marketId}/orders`, {
        cookie,
        body: { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '10000000' },
      }),
      await api('POST', `/problems/${market.problemId}/comments`, { cookie, body: { body: 'spam' } }),
      await api('POST', '/me/tokens', { cookie, body: { name: 'agent', scopes: ['read'] } }),
      await api('POST', '/me/agent-code', { cookie }),
      await api('POST', '/me/password', { cookie, body: { password: 'a very long new password' } }),
      await api('POST', '/agent/link/answer', { cookie, body: { id: 'x'.repeat(20), approve: true } }),
    ]) {
      expectBanned(res);
    }
  });

  it('I80: an agent code redeemed for a banned person mints no key', async () => {
    const { admin, mallory } = await setup();
    const { code } = await issueAgentCode(mallory.account);
    await ban(admin.token, 'mallory');
    expectBanned(await api('POST', '/agent/token', { body: { code } }));
    const [fresh] = await db.select().from(accounts).where(eq(accounts.id, mallory.account.id));
    await expect(mintToken({ account: fresh, name: 'x', scopes: ['read'] })).rejects.toMatchObject({
      code: 'account_banned',
    });
  });

  it('I80: a banned admin’s admin writes are refused too', async () => {
    const { admin } = await setup();
    const other = await personWithToken('other-admin', ['read', 'trade', 'admin']);
    await ban(other.token, 'admin');
    const verifier = await makeVerifier();
    expectBanned(await api('PUT', `/verifiers/${verifier.id}/block`, { token: admin.token, body: { reason: 'x' } }));
    expectBanned(await ban(admin.token, 'other-admin'));
  });

  it('I80: a market asked for before the ban does not open after it', async () => {
    const { admin, mallory } = await setup();
    const made = await makeVerifier('checking');
    await db.update(verifiers).set({ manifest: standInChecking }).where(eq(verifiers.id, made.id));
    const challenge = await makeChallenge('collatz', made.id);
    const asked = await api('POST', '/markets', {
      token: mallory.token,
      body: { challenge: challenge.slug, verifier: made.slug, dueAt: inDays(30) },
    });
    expect(asked.status).toBe(202);
    await ban(admin.token, 'mallory');
    await settlePendingMarkets(null, db);
    const [row] = await db.select().from(pendingMarkets).where(eq(pendingMarkets.id, asked.body.id));
    expect(row).toMatchObject({ status: 'failed', reason: 'account_banned' });
  });

  it('I80: lifting the ban lets the account write again', async () => {
    const { admin, mallory, market } = await setup();
    await ban(admin.token, 'mallory');
    const lifted = await api('DELETE', '/accounts/mallory/ban', { token: admin.token });
    expect(lifted.status).toBe(200);
    expect(lifted.body).toEqual({ handle: 'mallory', banned: false, bannedAt: null, bannedBy: null, reason: null });
    // Idempotent.
    expect((await api('DELETE', '/accounts/mallory/ban', { token: admin.token })).status).toBe(200);
    const fill = await api('POST', `/markets/${market.marketId}/orders`, {
      token: mallory.token,
      body: { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '10000000' },
    });
    expect(fill.status).toBe(201);
    const comment = await api('POST', `/problems/${market.problemId}/comments`, {
      token: mallory.token,
      body: { body: 'sorry' },
    });
    expect(comment.status).toBe(201);
    expect(comment.body.author.banned).toBe(false);
    expect((await api('GET', '/me', { token: mallory.token })).body.banned).toBe(false);
  });
});
