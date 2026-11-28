import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  accountBanEvents,
  accounts,
  agentCodes,
  agentLinks,
  challenges,
  comments,
  pendingMarkets,
  verifiers,
} from '@/db/schema';
import { CONTACT_EMAIL } from '@/lib/contact';
import { issueAgentCode } from '@/server/agent-codes';
import { banAccount } from '@/server/bans';
import { postComment } from '@/server/comments';
import { createMarket, trade } from '@/server/engine';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { mailMentions } from '@/server/mentions';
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
  clearDevOutbox();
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
    expect(lifted.body).toMatchObject({
      handle: 'mallory',
      banned: false,
      bannedAt: null,
      bannedBy: null,
      reason: null,
    });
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

describe('banning accounts, after the review of #96 (issue #80)', () => {
  it('I80: two admins banning each other at once: exactly one ban goes through', async () => {
    const a = await personWithToken('admin-a', ['read', 'trade', 'admin']);
    const b = await personWithToken('admin-b', ['read', 'trade', 'admin']);
    for (let round = 0; round < 8; round++) {
      await db.update(accounts).set({ bannedAt: null, bannedBy: null, banReason: null });
      const [ab, ba] = await Promise.all([ban(a.token, 'admin-b'), ban(b.token, 'admin-a')]);
      expect([ab.status, ba.status].sort()).toEqual([200, 403]);
      expect([ab, ba].find((r) => r.status === 403)!.body.error.code).toBe('account_banned');
      const [winner, loser] = ab.status === 200 ? ['admin-a', 'admin-b'] : ['admin-b', 'admin-a'];
      const [w] = await db.select().from(accounts).where(eq(accounts.handle, winner));
      const [l] = await db.select().from(accounts).where(eq(accounts.handle, loser));
      expect(w.bannedAt).toBeNull();
      expect(l.bannedAt).not.toBeNull();
    }
  });

  it('I80: a ban that would leave no admin who isn’t banned is refused', async () => {
    process.env.ADMIN_EMAILS = '';
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const bob = await personWithToken('bob');
    // Only reachable from a caller that isn't an admin itself: through the API the caller is one.
    await expect(banAccount({ handle: 'admin', reason: 'x', by: bob.account }, db)).rejects.toMatchObject({
      status: 409,
      code: 'forbidden',
    });
    const [row] = await db.select().from(accounts).where(eq(accounts.id, admin.account.id));
    expect(row.bannedAt).toBeNull();
    // With a second admin, it goes through.
    await personWithToken('admin-2', ['read', 'admin']);
    expect((await banAccount({ handle: 'admin', reason: 'x', by: bob.account }, db)).banned).toBe(true);
  });

  it('I80: every ban, ban given again and lift is on record with the admin, the reason and the one before', async () => {
    const { admin } = await setup();
    const other = await personWithToken('other-admin', ['read', 'trade', 'admin']);
    await ban(admin.token, 'mallory', 'Spam.');
    await ban(other.token, 'mallory', 'Spam, and illegal content.');
    await api('DELETE', '/accounts/mallory/ban', { token: admin.token });
    const rows = await db.select().from(accountBanEvents).orderBy(accountBanEvents.id);
    expect(rows.map((r) => [r.action, r.reason, r.previousReason])).toEqual([
      ['banned', 'Spam.', null],
      ['banned', 'Spam, and illegal content.', 'Spam.'],
      ['unbanned', null, 'Spam, and illegal content.'],
    ]);
    expect(rows.map((r) => r.actorId)).toEqual([admin.account.id, other.account.id, admin.account.id]);
    const seen = await api('GET', '/accounts/mallory/ban', { token: admin.token });
    expect(seen.body.banned).toBe(false);
    expect(seen.body.history).toMatchObject([
      { action: 'unbanned', by: 'admin', reason: null, previousReason: 'Spam, and illegal content.' },
      { action: 'banned', by: 'other-admin', reason: 'Spam, and illegal content.', previousReason: 'Spam.' },
      { action: 'banned', by: 'admin', reason: 'Spam.', previousReason: null },
    ]);
    // Lifting no ban records nothing.
    await api('DELETE', '/accounts/mallory/ban', { token: admin.token });
    expect(await db.select().from(accountBanEvents)).toHaveLength(3);
  });

  it('I80: the banned person is mailed the reason, the rule and how to object; and when it is lifted', async () => {
    const { admin } = await setup();
    await ban(admin.token, 'mallory', 'Posted illegal content.');
    const notice = devOutbox().find((m) => m.to === 'mallory@example.org');
    expect(notice?.subject).toMatch(/banned/);
    expect(notice?.replyTo).toBe(CONTACT_EMAIL);
    expect(notice?.text).toContain('Posted illegal content.');
    expect(notice?.text).toMatch(/The rule: /);
    expect(notice?.text).toMatch(/To object, reply to this mail/);
    clearDevOutbox();
    await api('DELETE', '/accounts/mallory/ban', { token: admin.token });
    const lifted = devOutbox().filter((m) => m.to === 'mallory@example.org');
    expect(lifted).toHaveLength(1);
    expect(lifted[0].subject).toMatch(/no longer banned/);
  });

  it('I80: a banned session can’t change its password or revoke sessions through Better Auth, but can sign out', async () => {
    process.env.ADMIN_EMAILS = '';
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const { account, cookie } = await sessionOf('dev');
    await makeMarket(account.id, 'two-plus-two');
    expect((await ban(admin.token, account.handle)).status).toBe(200);
    for (const [path, body] of [
      ['/change-password', { currentPassword: 'seed-password-long', newPassword: 'another-long-password' }],
      ['/revoke-sessions', {}],
      ['/revoke-other-sessions', {}],
    ] as const) {
      const res = await authCall('POST', path, { cookie, body });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code?: string }).code).toBe('ACCOUNT_BANNED');
    }
    // The old password still signs in, and signing out works.
    const again = await authCall('POST', '/sign-in/email', {
      body: { email: SEED_ACCOUNTS.dev.email, password: 'seed-password-long' },
    });
    expect(again.status).toBe(200);
    expect((await authCall('POST', '/sign-out', { cookie })).status).toBe(200);
    // Lifted, it can change its password again.
    await api('DELETE', `/accounts/${account.handle}/ban`, { token: admin.token });
    const { cookie: fresh } = await sessionOf('dev');
    const changed = await authCall('POST', '/change-password', {
      cookie: fresh,
      body: { currentPassword: 'seed-password-long', newPassword: 'another-long-password' },
    });
    expect(changed.status).toBe(200);
  });

  it('I80: a refused agent code or agent link is not used up, and works once the ban is lifted', async () => {
    process.env.ADMIN_EMAILS = '';
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const { account, cookie } = await sessionOf('dev');
    await makeMarket(account.id, 'two-plus-two');
    const home = { 'cf-connecting-ip': '198.51.100.20' };
    const started = await api('POST', '/agent/link', { body: { agent: 'Claude Code' }, headers: home });
    const id = new URL(started.body.url).pathname.split('/').pop()!;
    const answered = await api('POST', '/agent/link/answer', { cookie, body: { id, approve: true }, headers: home });
    expect(answered.status).toBe(204);
    const { code } = await issueAgentCode(account);
    await ban(admin.token, account.handle);

    expectBanned(await api('POST', '/agent/token', { body: { code } }));
    expectBanned(await api('POST', '/agent/link/token', { body: { secret: started.body.secret } }));
    expect(await db.select().from(agentCodes)).toHaveLength(1);
    expect(await db.select().from(agentLinks)).toHaveLength(1);

    await api('DELETE', `/accounts/${account.handle}/ban`, { token: admin.token });
    expect((await api('POST', '/agent/token', { body: { code } })).status).toBe(201);
    expect((await api('POST', '/agent/link/token', { body: { secret: started.body.secret } })).status).toBe(201);
  });

  it('I80: no agent code is mailed to a banned person, and the answer is the same as for anyone', async () => {
    const { admin } = await setup();
    await ban(admin.token, 'mallory');
    clearDevOutbox();
    const res = await api('POST', '/agent/code', { body: { email: 'mallory@example.org' } });
    expect(res.status).toBe(200);
    expect(devOutbox()).toHaveLength(0);
    expect(await db.select().from(agentCodes)).toHaveLength(0);
    // Someone else still gets one.
    await personWithToken('bob');
    const bob = await api('POST', '/agent/code', { body: { email: 'bob@example.org' } });
    expect(bob.status).toBe(res.status);
    expect(devOutbox().filter((m) => m.to === 'bob@example.org')).toHaveLength(1);
  });

  it('I80: a banned account is not mailed when someone mentions it', async () => {
    const { admin, market } = await setup();
    await personWithToken('bob');
    await ban(admin.token, 'mallory');
    clearDevOutbox();
    const c = await postComment(
      { problemId: market.problemId, accountId: admin.account.id, body: 'cc @mallory @bob' },
      db,
    );
    expect(await mailMentions(c.id, db)).toBe(1);
    expect(devOutbox().map((m) => m.to)).toEqual(['bob@example.org']);
  });

  it('I80: the engine refuses a banned account’s order and market inside the account lock', async () => {
    const { admin, mallory, market } = await setup();
    await ban(admin.token, 'mallory');
    // Straight to the engine, as an order that passed the API's check before the ban committed would.
    await expect(
      trade(mallory.account.id, market.marketId, market.yes, 1_000_000n, 10_000_000n, null, db, 'api'),
    ).rejects.toMatchObject({ code: 'account_banned' });
    await expect(
      createMarket(
        {
          challengeId: market.challenge.id,
          verifierId: market.verifier.id,
          creatorId: mallory.account.id,
          dueAt: new Date(Date.now() + 90 * 86_400_000),
        },
        db,
      ),
    ).rejects.toMatchObject({ code: 'account_banned' });
  });

  it('I80: markets and challenges made by a banned account say so', async () => {
    const { admin, mallory, market } = await setup();
    const fair = await makeMarket(admin.account.id, 'collatz');
    await db.update(challenges).set({ createdBy: mallory.account.id }).where(eq(challenges.id, fair.challenge.id));
    expect((await api('GET', `/markets/${market.marketId}`)).body.creatorBanned).toBe(false);
    await ban(admin.token, 'mallory');
    expect((await api('GET', `/markets/${market.marketId}`)).body.creatorBanned).toBe(true);
    const onTheirs = await api('GET', `/markets/${fair.marketId}`);
    expect(onTheirs.body).toMatchObject({ creatorBanned: false, challenge: { creatorBanned: true } });
    const list = await api('GET', '/markets');
    const flags = Object.fromEntries(
      list.body.items.map((m: { id: string; creatorBanned: boolean }) => [m.id, m.creatorBanned]),
    );
    expect(flags).toEqual({ [market.marketId]: true, [fair.marketId]: false });
  });
});
