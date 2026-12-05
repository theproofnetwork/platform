/**
 * Issue #360: whether a handle is free, and changing one. The check endpoint, the change (once in 30 days, the old
 * handle reserved for 90, the races), what leads from an old handle to the new (profile page lookups, the API, `@`
 * mentions), what stays (sessions, API keys, money). Against a real Postgres.
 */
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { session, user } from '@/db/auth-schema';
import { accounts, events, handleHistory } from '@/db/schema';
import { createAccount, ensureAccountForUser, handleFrom, setPlatformAccount } from '@/server/accounts';
import { setAdmin } from '@/server/admins';
import { changeHandle, checkHandle, formerHolderOf, HandleUnavailableError } from '@/server/handles';
import { api, personWithToken } from './api-client';
import { asStaff, closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';
import { expectSignedIn, personWithSession } from './sessions';

// Transfers are paused (#285); the test of whom money may be sent to is of transfers as they work when on.
vi.mock('@/lib/transfer-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transfer-limits')>()),
  TRANSFERS_ENABLED: true,
}));

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

const DAY_MS = 86_400_000;
const post = (cookie: string, handle: string) => api('POST', '/me/handle', { cookie, body: { handle } });
const check = (handle: string, headers?: Record<string, string>) => api('GET', `/handles/${handle}`, { headers });
const handleOf = async (id: string) => (await db.select().from(accounts).where(eq(accounts.id, id)))[0].handle;

/** Moves an account's last change `days` into the past, as if it had happened then. */
async function age(accountId: string, days: number) {
  await db
    .update(handleHistory)
    .set({
      changedAt: sql`${handleHistory.changedAt} - ${days} * interval '1 day'`,
      reservedUntil: sql`${handleHistory.reservedUntil} - ${days} * interval '1 day'`,
    })
    .where(eq(handleHistory.accountId, accountId));
}

describe('GET /handles/{handle}: whether a handle is free (#360)', () => {
  it('F-360-AC1: says free, taken or invalid, in any case and with an @', async () => {
    await makeTrader('ada-lovelace');
    expect((await check('grace-hopper')).body).toEqual({ handle: 'grace-hopper', status: 'free', problem: null });
    expect((await check('ada-lovelace')).body.status).toBe('taken');
    expect((await check('ADA-Lovelace')).body).toMatchObject({ handle: 'ada-lovelace', status: 'taken' });
    expect((await check('@ada-lovelace')).body.status).toBe('taken');
    for (const bad of ['ab', 'a'.repeat(31), 'two--hyphens', '-leading', 'trailing-', 'under_score', 'dots.here']) {
      const res = await check(encodeURIComponent(bad));
      expect(res.status, bad).toBe(200);
      expect(res.body.status, bad).toBe('invalid');
      expect(res.body.problem, bad).toEqual(expect.any(String));
    }
  });

  it('F-360-AC1: a handle the platform keeps answers exactly as a handle someone holds', async () => {
    await makeTrader('ada-lovelace');
    const held = (await check('ada-lovelace')).body;
    for (const reserved of ['qedmarket', 'admin', 'house', 'deleted-ab12cd', 'former-qedmarket-ab12', 'qed-market']) {
      const res = await check(reserved);
      expect(res.status, reserved).toBe(200);
      // The same words and shape: only the handle differs.
      expect({ ...res.body, handle: 'x' }, reserved).toEqual({ ...held, handle: 'x' });
    }
  });

  it('F-360-AC1: a handle somebody changed away from is taken for 90 days, and free for them', async () => {
    const ada = await personWithSession('ada');
    expect((await post(ada.cookie, 'ada-new')).status).toBe(200);
    expect((await check('ada')).body.status).toBe('taken');
    // Signed in as the one it was kept for, it is free: the change would accept it.
    const own = await api('GET', '/handles/ada', { cookie: ada.cookie });
    expect(own.body.status).toBe('free');
    // Signed in as someone else, it is not.
    const bob = await personWithSession('bob');
    expect((await api('GET', '/handles/ada', { cookie: bob.cookie })).body.status).toBe('taken');
    // Once the 90 days are over it is free for everyone.
    await age(ada.account.id, 91);
    expect((await check('ada')).body.status).toBe('free');
  });

  it('F-360-AC2: is rate limited per client IP, from a bucket of its own', async () => {
    const ip = { 'cf-connecting-ip': '203.0.113.7' };
    let last = 200;
    for (let i = 0; i < 40 && last === 200; i += 1) last = (await check('free-handle', ip)).status;
    expect(last).toBe(429);
    const limited = await check('free-handle', ip);
    expect(limited.body.error.code).toBe('rate_limited');
    expect(limited.headers.get('retry-after')).toBeTruthy();
    // Another client is not affected, and neither is the account's own bucket.
    expect((await check('free-handle', { 'cf-connecting-ip': '203.0.113.8' })).status).toBe(200);
  });

  it('F-360-AC2: a request for a handle of over 100 characters or with a NUL is refused, not run', async () => {
    expect((await check(encodeURIComponent('a'.repeat(201)))).status).toBe(400);
    expect((await check('ada%00x')).status).toBe(400);
  });
});

describe('POST /me/handle: change the handle (#360)', () => {
  it('F-360-AC3: changes it, keeps the old one for the account, and records the event', async () => {
    const ada = await personWithSession('ada');
    const before = await totalBalance();
    const res = await post(ada.cookie, 'Ada-L');
    expect(res.status).toBe(200);
    expect(res.body.handle).toBe('ada-l');
    expect(res.body.handleChange).toMatchObject({ allowed: false, reason: expect.stringContaining('30 days') });
    expect(await handleOf(ada.account.id)).toBe('ada-l');

    const [row] = await db.select().from(handleHistory).where(eq(handleHistory.accountId, ada.account.id));
    expect(row.handleLower).toBe('ada');
    expect(row.reservedUntil.getTime() - row.changedAt.getTime()).toBe(90 * DAY_MS);
    // No balance moves, nothing is minted or burnt.
    expect(await totalBalance()).toBe(before);

    const logged = async () =>
      db
        .select()
        .from(events)
        .where(and(eq(events.kind, 'account.handle_changed'), eq(events.accountId, ada.account.id)));
    for (let i = 0; i < 100 && (await logged()).length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(await logged()).toHaveLength(1);
  });

  it('F-360-AC3: asks for the same as the first handle: a shape, a free handle, not the platform’s words', async () => {
    const ada = await personWithSession('ada');
    await makeTrader('grace');
    for (const bad of ['ab', 'x'.repeat(31), 'no spaces', 'a--b', 'ünï']) {
      const res = await post(ada.cookie, bad);
      expect(res.status, bad).toBe(400);
      expect(res.body.error.code, bad).toBe('validation_error');
    }
    for (const taken of ['grace', 'GRACE', 'qedmarket', 'admin', 'deleted-123456', 'qed-market']) {
      const res = await post(ada.cookie, taken);
      expect(res.status, taken).toBe(409);
      expect(res.body.error.code, taken).toBe('handle_taken');
    }
    const same = await post(ada.cookie, 'ada');
    expect(same.status).toBe(400);
    // Nothing changed, nothing was kept, the cooldown did not start.
    expect(await handleOf(ada.account.id)).toBe('ada');
    expect(await db.select().from(handleHistory)).toHaveLength(0);
    expect((await post(ada.cookie, 'ada-ok')).status).toBe(200);
  });

  it('F-360-AC4: once in 30 days: a second change is refused until the 30 days are over', async () => {
    const ada = await personWithSession('ada');
    expect((await post(ada.cookie, 'ada-one')).status).toBe(200);
    const again = await post(ada.cookie, 'ada-two');
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('handle_cooldown');
    const availableAt = new Date(again.body.error.details.availableAt).getTime();
    expect(Math.abs(availableAt - (Date.now() + 30 * DAY_MS))).toBeLessThan(60_000);
    expect(await handleOf(ada.account.id)).toBe('ada-one');

    await age(ada.account.id, 29);
    expect((await post(ada.cookie, 'ada-two')).status).toBe(409);
    await age(ada.account.id, 2);
    const ok = await post(ada.cookie, 'ada-two');
    expect(ok.status).toBe(200);
    expect(ok.body.handleChange.allowed).toBe(false);
    // Two changes, both kept: ada and ada-one are the account's former handles.
    const kept = await db.select().from(handleHistory).where(eq(handleHistory.accountId, ada.account.id));
    expect(kept.map((r) => r.handleLower).sort()).toEqual(['ada', 'ada-one']);
  });

  it('F-360-AC5: the old handle is reserved for 90 days: nobody else can take it, by change, sign-up or first name', async () => {
    const ada = await personWithSession('ada');
    const bob = await personWithSession('bob');
    expect((await post(ada.cookie, 'ada-new')).status).toBe(200);

    // Another account's change to it.
    const taken = await post(bob.cookie, 'ada');
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('handle_taken');
    expect(await handleOf(bob.account.id)).toBe('bob');

    // A new account that would be given it by its name gets another handle.
    const userId = randomUUID();
    await db.insert(user).values({ id: userId, name: 'Ada', email: 'ada-new-user@example.org', emailVerified: true });
    const made = await ensureAccountForUser({ id: userId, name: 'Ada', email: 'ada-new-user@example.org' });
    expect(made.handle).toMatch(/^ada-[0-9a-f]{4}$/);
    const newcomer = await personWithSession('newcomer', '');
    const named = await api('PATCH', '/me', { cookie: newcomer.cookie, body: { displayName: 'Ada' } });
    expect(named.status).toBe(200);
    expect(named.body.handle).not.toBe('ada');
    expect(named.body.handle).toMatch(/^ada-[0-9a-f]{4}$/);

    // A handle chosen on the form, with the first name, is refused, not made unique.
    const chooser = await personWithSession('chooser', '');
    const chose = await api('PATCH', '/me', { cookie: chooser.cookie, body: { displayName: 'Ada', handle: 'ada' } });
    expect(chose.status).toBe(409);
    expect(chose.body.error.code).toBe('handle_taken');

    // createAccount, which every other path ends in, refuses it and rolls back (the grant too).
    const total = await totalBalance();
    await expect(createAccount({ handle: 'ada', displayName: 'Ada' }, db)).rejects.toBeInstanceOf(
      HandleUnavailableError,
    );
    expect(await totalBalance()).toBe(total);
    expect(await db.select().from(accounts).where(eq(accounts.handle, 'ada'))).toHaveLength(0);

    // After the 90 days anyone can have it.
    await age(ada.account.id, 91);
    expect((await post(bob.cookie, 'ada')).status).toBe(200);
  });

  it('F-360-AC5: the account can take its old handle back; and it is then its handle, not a former one', async () => {
    const ada = await personWithSession('ada');
    expect((await post(ada.cookie, 'ada-new')).status).toBe(200);
    await age(ada.account.id, 31);
    expect((await post(ada.cookie, 'ada')).status).toBe(200);
    expect(await handleOf(ada.account.id)).toBe('ada');
    // Held again: it is not the "former" handle of anyone.
    expect(await formerHolderOf('ada')).toBeNull();
    expect((await formerHolderOf('ada-new'))?.handle).toBe('ada');
  });

  it('F-360-AC6: two accounts changing to the same handle at once: exactly one gets it', async () => {
    for (let round = 0; round < 5; round += 1) {
      await resetDatabase();
      const [a, b, c] = await Promise.all([makeTrader('a-one'), makeTrader('b-one'), makeTrader('c-one')]);
      const results = await Promise.allSettled([a, b, c].map((x) => changeHandle(x, 'the-prize', db)));
      expect(
        results.filter((r) => r.status === 'fulfilled'),
        `round ${round}`,
      ).toHaveLength(1);
      for (const r of results) {
        if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'handle_taken', status: 409 });
      }
      const holders = await db.select().from(accounts).where(eq(accounts.handle, 'the-prize'));
      expect(holders).toHaveLength(1);
      // Only the winner has a history row.
      const rows = await db.select().from(handleHistory);
      expect(rows.map((r) => r.accountId)).toEqual([holders[0].id]);
    }
  });

  it('F-360-AC6: changing away from a handle and another account taking it at the same moment never gives both', async () => {
    for (let round = 0; round < 8; round += 1) {
      await resetDatabase();
      const holder = await makeTrader('the-name');
      const taker = await makeTrader('taker');
      const [moved, took] = await Promise.allSettled([
        changeHandle(holder, 'somewhere-else', db),
        changeHandle(taker, 'the-name', db),
      ]);
      // The holder always moves. The taker cannot have it: while the holder had it, it was held; after, it was reserved.
      expect(moved.status, `round ${round}`).toBe('fulfilled');
      expect(took.status, `round ${round}`).toBe('rejected');
      expect(await handleOf(taker.id)).toBe('taker');
      expect(await handleOf(holder.id)).toBe('somewhere-else');
    }
  });

  it('F-360-AC6: one account asking twice at once (a double click) changes once', async () => {
    for (let round = 0; round < 5; round += 1) {
      await resetDatabase();
      const ada = await makeTrader('ada');
      const results = await Promise.allSettled([changeHandle(ada, 'ada-one', db), changeHandle(ada, 'ada-two', db)]);
      expect(
        results.filter((r) => r.status === 'fulfilled'),
        `round ${round}`,
      ).toHaveLength(1);
      expect(await db.select().from(handleHistory).where(eq(handleHistory.accountId, ada.id))).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected');
      expect(rejected && rejected.status === 'rejected' && rejected.reason).toMatchObject({ code: 'handle_cooldown' });
    }
  });

  it('F-360-AC7: the platform’s account and admins keep their handle; house accounts have none to change', async () => {
    const root = await personWithSession('root-person');
    const platform = await setPlatformAccount(root.account, db);
    const platformRes = await post(await expectSignedIn(root.email), 'something-else');
    expect(platformRes.status).toBe(403);
    expect(await handleOf(platform.id)).toBe('qedmarket');

    const boss = await personWithSession('boss');
    await asStaff(boss.account);
    await setAdmin(boss.account, true, db);
    expect((await post(boss.cookie, 'the-boss')).status).toBe(403);
    expect(await handleOf(boss.account.id)).toBe('boss');
    expect((await api('GET', '/me', { cookie: boss.cookie })).body.handleChange).toMatchObject({
      allowed: false,
      reason: expect.any(String),
    });

    const [house] = await db
      .insert(accounts)
      .values({ handle: 'house:treasury', displayName: 'Treasury', isHouse: true })
      .returning();
    await expect(changeHandle(house, 'treasure', db)).rejects.toMatchObject({ status: 403 });
    // Nothing of the three was kept.
    expect(await db.select().from(handleHistory)).toHaveLength(0);
  });

  it('F-360-AC7: only a signed-in session may change it, never an API key; and nobody signed out', async () => {
    const ada = await personWithToken('ada');
    const viaKey = await api('POST', '/me/handle', { token: ada.token, body: { handle: 'ada-key' } });
    expect(viaKey.status).toBe(403);
    expect(viaKey.body.error.code).toBe('session_required');
    expect((await api('POST', '/me/handle', { body: { handle: 'ada-anon' } })).status).toBe(401);
    expect(await handleOf(ada.account.id)).toBe('ada');
  });

  it('F-360-AC8: sessions, API keys, money and what the account owns stay with it', async () => {
    const ada = await personWithSession('ada');
    const key = await personWithToken('ada-agent');
    // A key on the same account as a session: mint through the session.
    const minted = await api('POST', '/me/tokens', {
      cookie: ada.cookie,
      body: { name: 'agent', scopes: ['read', 'trade'] },
    });
    expect(minted.status).toBe(201);
    const sessionsBefore = await db.select().from(session);
    expect(await post(ada.cookie, 'ada-moved').then((r) => r.status)).toBe(200);

    // The same cookie and the same key, no sign-in again, now speak for @ada-moved.
    expect((await api('GET', '/me', { cookie: ada.cookie })).body.handle).toBe('ada-moved');
    expect((await api('GET', '/me', { token: minted.body.token })).body).toMatchObject({
      id: ada.account.id,
      handle: 'ada-moved',
    });
    expect(await db.select().from(session)).toHaveLength(sessionsBefore.length);
    expect(key.account.id).not.toBe(ada.account.id);
  });
});

describe('a handle someone changed away from leads to them (#360)', () => {
  it('F-360-AC9: the API answers a former handle with a 307 to the current one, query string kept', async () => {
    const ada = await personWithSession('ada');
    expect((await post(ada.cookie, 'ada-new')).status).toBe(200);

    for (const [path, suffix] of [
      ['/accounts/ada', ''],
      ['/accounts/ada/positions', '/positions'],
      ['/accounts/ada/comments?limit=5', '/comments?limit=5'],
    ] as const) {
      const res = await api('GET', path);
      expect(res.status, path).toBe(307);
      expect(res.body.error).toMatchObject({ code: 'handle_changed', details: { handle: 'ada-new' } });
      expect(res.headers.get('location'), path).toBe(`/api/v1/accounts/ada-new${suffix}`);
    }
    // The current handle answers, as before; a handle nobody had is a 404.
    expect((await api('GET', '/accounts/ada-new')).status).toBe(200);
    expect((await api('GET', '/accounts/ada-new/positions')).status).toBe(200);
    expect((await api('GET', '/accounts/nobody-at-all')).status).toBe(404);
    // Never for writes by handle: an admin's ban by a former handle finds nobody.
    const boss = await personWithToken('boss', ['read', 'trade', 'admin']);
    await asStaff(boss.account);
    await setAdmin(boss.account, true, db);
    const banned = await api('POST', '/accounts/ada/ban', { token: boss.token, body: { reason: 'x' } });
    expect(banned.status).toBe(404);
  });

  it('F-360-AC9: a filter by a former handle reads as the current one', async () => {
    const ada = await personWithSession('ada');
    const market = await makeMarket(ada.account.id, 'two-plus-two', 'Two plus two');
    expect((await post(ada.cookie, 'ada-new')).status).toBe(200);
    const byOld = await api('GET', '/markets?creator=ada');
    const byNew = await api('GET', '/markets?creator=ada-new');
    expect(byOld.status).toBe(200);
    expect(byOld.body.items.map((m: { id: string }) => m.id)).toEqual([market.marketId]);
    expect(byNew.body.items.map((m: { id: string }) => m.id)).toEqual([market.marketId]);
  });

  it('F-360-AC9: the handle goes to whoever holds it now, not to the former holder', async () => {
    const ada = await personWithSession('ada');
    const bob = await personWithSession('bob');
    expect((await post(ada.cookie, 'ada-new')).status).toBe(200);
    await age(ada.account.id, 91);
    expect((await post(bob.cookie, 'ada')).status).toBe(200);
    // `ada` is bob's now; the account that had it is not what it leads to.
    expect(await formerHolderOf('ada')).toBeNull();
    expect((await api('GET', '/accounts/ada')).body).toMatchObject({ id: bob.account.id });
  });

  it('F-360-AC9: a handle that has been several accounts’ leads to the newest', async () => {
    const ada = await makeTrader('ada');
    const t0 = new Date('2026-01-01T00:00:00Z');
    await changeHandle(ada, 'ada-two', db, t0);
    const bob = await makeTrader('ada');
    await changeHandle(bob, 'bob-two', db, new Date(t0.getTime() + 200 * DAY_MS));
    expect((await formerHolderOf('ada'))?.accountId).toBe(bob.id);
  });

  it('F-360-AC9: money is sent to a current handle only, never to a former one', async () => {
    const ada = await personWithSession('ada');
    const bob = await personWithToken('bob');
    expect((await post(ada.cookie, 'ada-new')).status).toBe(200);
    const sent = await api('POST', '/me/transfers', { token: bob.token, body: { to: 'ada', amountMicro: '1000000' } });
    expect(sent.status).toBe(404);
    expect(sent.body.error.code).toBe('not_found');
    // Nor does the search for whom to pay find the old handle.
    const found = await api('GET', '/accounts?q=ada', { token: bob.token });
    expect(found.body.items.map((i: { handle: string }) => i.handle)).toEqual(['ada-new']);
  });
});

describe('@mentions of a handle that was changed (#360)', () => {
  async function setup() {
    const ada = await personWithSession('ada');
    const bob = await personWithToken('bob');
    const market = await makeMarket(bob.account.id, 'two-plus-two', 'Two plus two');
    const view = await api('GET', `/markets/${market.marketId}`);
    return { ada, bob, problemId: view.body.problem.id as string };
  }
  const say = (token: string, problemId: string, body: string) =>
    api('POST', `/problems/${problemId}/comments`, { token, body: { body } });

  it('F-360-AC10: an old @mention still names the person, and the inbox, kept by account id, still has it', async () => {
    const { ada, bob, problemId } = await setup();
    const said = await say(bob.token, problemId, 'Ask @ada, and not @nobody.');
    expect(said.status).toBe(201);
    expect(said.body.mentions).toEqual(['ada']);

    expect((await post(ada.cookie, 'ada-new')).status).toBe(200);
    // The text is what bob wrote, and still resolves: to the person it named.
    const list = await api('GET', `/problems/${problemId}/comments`);
    expect(list.body.comments[0].mentions).toEqual(['ada']);
    const profile = await api('GET', '/accounts/ada-new/comments');
    expect(profile.status).toBe(200);
    // The inbox is by account id.
    const inbox = await api('GET', '/me/mentions', { cookie: ada.cookie });
    expect(inbox.body.items).toHaveLength(1);
    expect(inbox.body.items[0].author.handle).toBe('bob');
  });

  it('F-360-AC10: a new comment with the old handle reaches the person; one with the new does too', async () => {
    const { ada, bob, problemId } = await setup();
    expect((await post(ada.cookie, 'ada-new')).status).toBe(200);
    expect((await say(bob.token, problemId, 'Hi @ada')).status).toBe(201);
    expect((await say(bob.token, problemId, 'Hi @ada-new')).status).toBe(201);
    const inbox = await api('GET', '/me/mentions', { cookie: ada.cookie });
    expect(inbox.body.items).toHaveLength(2);
  });

  it('F-360-AC10: after the 90 days, when somebody else takes the handle, a mention of it is theirs', async () => {
    const { ada, bob, problemId } = await setup();
    const carol = await personWithSession('carol');
    await say(bob.token, problemId, 'Ask @ada');
    expect((await post(ada.cookie, 'ada-new')).status).toBe(200);
    await age(ada.account.id, 91);
    expect((await post(carol.cookie, 'ada')).status).toBe(200);
    // Text is only text: `@ada` is whoever holds `ada` now. Carol is not told of a comment written before she had it.
    const list = await api('GET', `/problems/${problemId}/comments`);
    expect(list.body.comments[0].mentions).toEqual(['ada']);
    expect((await api('GET', '/me/mentions', { cookie: carol.cookie })).body.items).toHaveLength(0);
    expect((await api('GET', '/me/mentions', { cookie: ada.cookie })).body.items).toHaveLength(1);
  });
});

describe('the first handle, chosen with the first name (#360)', () => {
  it('F-360-AC11: PATCH /me with a handle makes it the account’s handle, and a handle that is taken is refused', async () => {
    await makeTrader('grace');
    const newcomer = await personWithSession('newcomer', '');
    const taken = await api('PATCH', '/me', {
      cookie: newcomer.cookie,
      body: { displayName: 'Grace', handle: 'grace' },
    });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('handle_taken');
    // The form can lose a race: nothing was saved, the person can choose again.
    expect(await handleOf(newcomer.account.id)).toBe(newcomer.account.handle);
    expect(newcomer.account.handle).toMatch(/^trader-/);

    const ok = await api('PATCH', '/me', {
      cookie: newcomer.cookie,
      body: { displayName: 'Ada Lovelace', handle: 'Ada' },
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ handle: 'ada', displayName: 'Ada Lovelace' });
    // Choosing is not changing: the 30 days have not started, and nothing is kept.
    expect(ok.body.handleChange.allowed).toBe(true);
    expect(await db.select().from(handleHistory)).toHaveLength(0);
  });

  it('F-360-AC11: a handle goes only with the first name; the old behaviour, a handle made from the name, stays', async () => {
    const named = await personWithSession('named');
    const later = await api('PATCH', '/me', {
      cookie: named.cookie,
      body: { displayName: 'New Name', handle: 'new-handle' },
    });
    expect(later.status).toBe(400);
    expect((await api('PATCH', '/me', { cookie: named.cookie, body: { handle: 'new-handle' } })).status).toBe(400);

    const a = await personWithSession('first-a', '');
    expect((await api('PATCH', '/me', { cookie: a.cookie, body: { displayName: 'Emmy Noether' } })).body.handle).toBe(
      'emmy-noether',
    );
    const b = await personWithSession('first-b', '');
    // Taken by `a`: made unique with a suffix, as ever, when no handle was chosen.
    expect(
      (await api('PATCH', '/me', { cookie: b.cookie, body: { displayName: 'Emmy Noether' } })).body.handle,
    ).toMatch(/^emmy-noether-[0-9a-f]{4}$/);
  });

  it('F-360-AC11: the form’s suggestion is what the server makes from a name', () => {
    expect(handleFrom('Émile Borel')).toBe('emile-borel');
    expect(handleFrom('Al')).toBe('trader');
  });
});

describe('checkHandle and the legacy handles (#360)', () => {
  it('F-360-AC12: a handle that differs from a held one only in case is taken', async () => {
    await db.insert(accounts).values({ handle: 'MixedCase', displayName: 'Old bot', isBot: true });
    expect((await checkHandle('mixedcase', null, db)).status).toBe('taken');
    const ada = await personWithSession('ada');
    expect((await post(ada.cookie, 'mixedcase')).status).toBe(409);
    // And a handle that was never anyone's, and is not kept, is free.
    expect((await checkHandle('fresh-name', null, db)).status).toBe('free');
    // `ada` renames to it, and `HandleUnavailableError` rolled nothing else back.
    expect(await handleOf(ada.account.id)).toBe('ada');
  });
});
