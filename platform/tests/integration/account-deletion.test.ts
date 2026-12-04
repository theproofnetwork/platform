/**
 * Issue #360: deleting an account. Asking (disabled at once, sessions and keys gone, signing in again cancels), the
 * daily job (a tombstone after 7 days: the row stays, the person goes, **no money moves**), what the tombstone is
 * (off the ranking and the search, "Deleted user" where it wrote, the tape still anonymous), and the address
 * (a keyed hash kept, a second sign-up refused with no starting grant). Against a real Postgres.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prerender } from 'react-dom/static';
import type { ReactNode } from 'react';
import { account as credential, apikey, session, user, verification } from '@/db/auth-schema';
import { accountLinks, accounts, deletedEmails, events, handleHistory, invites, positions } from '@/db/schema';
import { createAccount, ensureAccountForUser, setPlatformAccount } from '@/server/accounts';
import { setAdmin } from '@/server/admins';
import { requestAgentCode } from '@/server/agent-codes';
import { getAuth } from '@/server/better-auth';
import { postComment } from '@/server/comments';
import {
  cancelDeletionOfUser,
  completeDeletion,
  completeDueDeletions,
  deletionRefusedReason,
  emailHash,
  isAddressDeleted,
  requestDeletion,
} from '@/server/deletion';
import { resolve, trade } from '@/server/engine';
import { changeHandle } from '@/server/handles';
import { reconcileBalances } from '@/server/ledger';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { setProfileLinks } from '@/server/profile-links';
import { mintToken } from '@/server/tokens';
import { sendTransfer } from '@/server/transfers';
import { TRANSFER_MIN_MICRO } from '@/lib/transfer-limits';
import { api, authCall, cookieFrom } from './api-client';
import {
  asStaff,
  balanceOf,
  closePool,
  db,
  makeMarket,
  makeTrader,
  resetDatabase,
  STARTING_MICRO,
  totalBalance,
} from './helpers';
import { personWithSession, signIn } from './sessions';

// Transfers are paused (#285); the page of a deleted account is looked at as it is when they are on.
vi.mock('@/lib/transfer-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transfer-limits')>()),
  TRANSFERS_ENABLED: true,
}));
// The pages read their viewer from the request; here it is whoever `viewer` names.
let viewer: { account: typeof accounts.$inferSelect; isAdmin: boolean } | null = null;
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [{ name: 'better-auth.session_token', value: 'x' }] }),
}));
vi.mock('@/server/auth', async (actual) => ({
  ...(await actual<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => viewer,
}));
vi.mock('next/navigation', async (actual) => ({
  ...(await actual<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh() {}, push() {} }),
}));

/** The page once every boundary has resolved, as the browser ends up with it (#289). */
async function streamed(node: ReactNode): Promise<string> {
  const { prelude } = await prerender(node);
  return (await new Response(prelude).text()).replaceAll('<!-- -->', '');
}

beforeEach(async () => {
  await resetDatabase();
  clearDevOutbox();
  viewer = null;
  process.env.STARTING_BALANCE_MICRO = STARTING_MICRO.toString();
}, 60_000);

afterAll(closePool);

const DAY_MS = 86_400_000;
const ask = (cookie: string, handle: string) => api('POST', '/me/delete', { cookie, body: { handle } });
const rowOf = async (id: string) => (await db.select().from(accounts).where(eq(accounts.id, id)))[0];
const after = (days: number, extra = 0) => new Date(Date.now() + days * DAY_MS + extra);

/** A person who asked to delete their account and whose 7 days are over; the job has run. */
async function deleted(name: string, userName = name, email = `${name}@example.org`) {
  const person = await personWithSession(name, userName, email);
  const res = await ask(person.cookie, person.account.handle);
  expect(res.status).toBe(200);
  expect(await completeDueDeletions({ now: after(8) }, db)).toBeGreaterThanOrEqual(1);
  return person;
}

describe('POST /me/delete: asking (#360)', () => {
  it('F-360-AC13: disables the account at once: sessions and API keys end, nobody can act as it', async () => {
    const ada = await personWithSession('ada');
    const key = await mintToken({ account: ada.account, name: 'agent', scopes: ['read', 'trade'] });
    expect((await api('GET', '/me', { cookie: ada.cookie })).status).toBe(200);
    expect((await api('GET', '/me', { token: key.token })).status).toBe(200);

    const res = await ask(ada.cookie, 'ada');
    expect(res.status).toBe(200);
    const requested = new Date(res.body.requestedAt).getTime();
    expect(new Date(res.body.deletesAt).getTime() - requested).toBe(7 * DAY_MS);

    expect((await api('GET', '/me', { cookie: ada.cookie })).status).toBe(401);
    expect((await api('GET', '/me', { token: key.token })).status).toBe(401);
    expect(await db.select().from(session).where(eq(session.userId, ada.userId))).toEqual([]);
    expect(await db.select().from(apikey).where(eq(apikey.referenceId, ada.userId))).toEqual([]);
    // Nothing public changed yet, and nothing was touched on the account but the request.
    const row = await rowOf(ada.account.id);
    expect(row).toMatchObject({ handle: 'ada', displayName: 'ada', deletedAt: null, userId: ada.userId });
    expect(row.deletionRequestedAt).toBeInstanceOf(Date);
    expect(row.balanceMicro).toBe(ada.account.balanceMicro);
  });

  it('F-360-AC13: needs the handle typed, in any case and with an @; a wrong one changes nothing', async () => {
    const ada = await personWithSession('ada');
    for (const wrong of ['', 'adaa', 'bob', 'Ada Lovelace']) {
      const res = await ask(ada.cookie, wrong);
      expect(res.status, wrong).toBe(400);
    }
    expect((await rowOf(ada.account.id)).deletionRequestedAt).toBeNull();
    expect((await api('GET', '/me', { cookie: ada.cookie })).status).toBe(200);
    expect((await ask(ada.cookie, '@ADA')).status).toBe(200);
  });

  it('F-360-AC13: is for a signed-in session only: an API key cannot, and without credentials it is a 401', async () => {
    const ada = await personWithSession('ada');
    const key = await mintToken({ account: ada.account, name: 'agent', scopes: ['read', 'trade'] });
    const withKey = await api('POST', '/me/delete', { token: key.token, body: { handle: 'ada' } });
    expect(withKey.status).toBe(403);
    expect(withKey.body.error.code).toBe('session_required');
    expect((await api('POST', '/me/delete', { body: { handle: 'ada' } })).status).toBe(401);
    expect((await rowOf(ada.account.id)).deletionRequestedAt).toBeNull();
  });

  it('F-360-AC14: not the platform’s account, an admin’s, the house’s, or one with no sign-in', async () => {
    const site = await personWithSession('site');
    const platform = await setPlatformAccount(site.account, db);
    const res = await ask(site.cookie, platform.handle);
    expect(res.status).toBe(403);

    const boss = await personWithSession('boss');
    await asStaff(boss.account);
    await setAdmin(boss.account, true, db);
    expect((await ask(boss.cookie, 'boss')).status).toBe(403);

    const house = await makeTrader('the-bank');
    await db.update(accounts).set({ isHouse: true }).where(eq(accounts.id, house.id));
    expect(deletionRefusedReason(await rowOf(house.id))).toEqual(expect.any(String));
    await expect(requestDeletion(await rowOf(house.id), 'the-bank', db)).rejects.toMatchObject({ status: 403 });
    // An account made without a sign-in (a market's maker, an agent's) has none to delete.
    const bot = await createAccount({ handle: 'a-bot', displayName: 'A bot', isBot: true }, db);
    await expect(requestDeletion(bot, 'a-bot', db)).rejects.toMatchObject({ status: 403 });

    for (const id of [platform.id, boss.account.id, house.id, bot.id]) {
      expect((await rowOf(id)).deletionRequestedAt, id).toBeNull();
    }
    // And the job never completes one, whatever its row says.
    await db
      .update(accounts)
      .set({ deletionRequestedAt: after(-30) })
      .where(eq(accounts.id, boss.account.id));
    expect(await completeDueDeletions({}, db)).toBe(0);
    expect((await rowOf(boss.account.id)).deletedAt).toBeNull();
  });

  it('F-360-AC13: a banned account may delete itself', async () => {
    const ada = await personWithSession('ada');
    await db.update(accounts).set({ bannedAt: new Date(), banReason: 'spam' }).where(eq(accounts.id, ada.account.id));
    expect((await api('POST', '/me/handle', { cookie: ada.cookie, body: { handle: 'ada-2' } })).status).toBe(403);
    expect((await ask(ada.cookie, 'ada')).status).toBe(200);
  });

  it('F-360-AC13: asking twice keeps the first time', async () => {
    const ada = await personWithSession('ada');
    const first = await requestDeletion(ada.account, 'ada', db, after(-2));
    const again = await requestDeletion(await rowOf(ada.account.id), 'ada', db, after(0));
    expect(again.requestedAt).toEqual(first.requestedAt);
    expect(again.deletesAt.getTime() - first.requestedAt.getTime()).toBe(7 * DAY_MS);
    const logged = async () =>
      db
        .select()
        .from(events)
        .where(and(eq(events.kind, 'account.deletion_requested'), eq(events.accountId, ada.account.id)));
    for (let i = 0; i < 100 && (await logged()).length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect((await logged()).length).toBeGreaterThanOrEqual(1);
  });

  it('F-360-AC13: is refused when this site has no key for the address hashes, and nothing is started', async () => {
    const ada = await personWithSession('ada');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DELETED_EMAIL_SECRET', '');
    try {
      await expect(requestDeletion(ada.account, 'ada', db)).rejects.toMatchObject({
        status: 503,
        code: 'deletion_unavailable',
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await rowOf(ada.account.id)).deletionRequestedAt).toBeNull();
    expect((await api('GET', '/me', { cookie: ada.cookie })).status).toBe(200);
  });
});

describe('the 7 days (#360)', () => {
  it('F-360-AC13: signing in again within them cancels the deletion', async () => {
    const ada = await personWithSession('ada');
    expect((await ask(ada.cookie, 'ada')).status).toBe(200);
    expect((await rowOf(ada.account.id)).deletionRequestedAt).not.toBeNull();

    // A password sign-in makes a session, and any session cancels.
    const back = await signIn(ada.email);
    expect(back.status).toBe(200);
    expect((await rowOf(ada.account.id)).deletionRequestedAt).toBeNull();
    expect((await api('GET', '/me', { cookie: back.cookie })).status).toBe(200);
    // The sessions and keys that were ended stay ended (a new session is the way back in); the account is whole.
    expect(await db.select().from(session).where(eq(session.userId, ada.userId))).toHaveLength(1);
    // Nothing is left for the job, however long it waits.
    expect(await completeDueDeletions({ now: after(30) }, db)).toBe(0);
    expect((await rowOf(ada.account.id)).deletedAt).toBeNull();
  });

  it('F-360-AC13: the daily job waits out the 7 days, then makes the tombstone', async () => {
    const ada = await personWithSession('ada');
    await ask(ada.cookie, 'ada');
    expect(await completeDueDeletions({ now: after(6, 23 * 3_600_000) }, db)).toBe(0);
    expect((await rowOf(ada.account.id)).deletedAt).toBeNull();
    expect(await completeDueDeletions({ now: after(7, 60_000) }, db)).toBe(1);
    expect((await rowOf(ada.account.id)).deletedAt).toBeInstanceOf(Date);
    // Again: nothing more to do.
    expect(await completeDueDeletions({ now: after(9) }, db)).toBe(0);
    expect(await completeDeletion(ada.account.id, db, after(9))).toBe(false);
  });

  it('F-360-AC13: one account that cannot be completed does not stop the others', async () => {
    const people = [await personWithSession('ann'), await personWithSession('bea'), await personWithSession('cat')];
    for (const p of people) await ask(p.cookie, p.account.handle);
    // DDL takes no parameters: the id is our own uuid.
    await db.execute(
      sql.raw(`
      create or replace function test_fail_deletion() returns trigger language plpgsql as $$
      begin
        if new.deleted_at is not null and old.id = '${people[0].account.id}'::uuid then
          raise exception 'cannot delete this one';
        end if;
        return new;
      end $$`),
    );
    await db.execute(
      sql.raw(
        'create trigger test_fail_deletion before update on accounts for each row execute function test_fail_deletion()',
      ),
    );
    try {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await completeDueDeletions({ now: after(8) }, db)).toBe(2);
      expect(quiet).toHaveBeenCalled();
      quiet.mockRestore();
    } finally {
      await db.execute(sql.raw('drop trigger if exists test_fail_deletion on accounts'));
      await db.execute(sql.raw('drop function if exists test_fail_deletion()'));
    }
    // The failed one is as it was, still pending, and the next run takes it.
    const [ann, bea, cat] = await Promise.all(people.map((p) => rowOf(p.account.id)));
    expect(ann).toMatchObject({ deletedAt: null, handle: 'ann', userId: people[0].userId });
    expect(bea.deletedAt).not.toBeNull();
    expect(cat.deletedAt).not.toBeNull();
    expect((await db.select().from(user).where(eq(user.id, people[0].userId))).length).toBe(1);
    expect(await completeDueDeletions({ now: after(8) }, db)).toBe(1);
  });

  it('F-360-AC13: cancelDeletionOfUser says whether there was something to cancel', async () => {
    const ada = await personWithSession('ada');
    expect(await cancelDeletionOfUser(ada.userId)).toBe(false);
    await requestDeletion(ada.account, 'ada', db);
    expect(await cancelDeletionOfUser(ada.userId)).toBe(true);
    expect(await cancelDeletionOfUser(ada.userId)).toBe(false);
  });
});

describe('the tombstone (#360)', () => {
  it('F-360-AC13: keeps the row, names it "Deleted user", clears what is personal, and ends the sign-in', async () => {
    const ada = await personWithSession('ada', 'Ada Lovelace', 'ada@ethz.ch');
    const first = ada.account.handle;
    await mintToken({ account: ada.account, name: 'agent', scopes: ['read'] });
    await db.insert(verification).values({
      id: 'v1',
      identifier: 'email-verification-otp-ada@ethz.ch',
      value: 'x',
      expiresAt: new Date(Date.now() + DAY_MS),
    });
    await db.insert(invites).values({ email: 'ada@ethz.ch', institution: 'ETH Zurich' });
    const market = await makeMarket((await makeTrader('maker')).id);
    await db.execute(
      sql`insert into follows (account_id, problem_id) select ${ada.account.id}::uuid, problem_id from markets where id = ${market.marketId}::uuid`,
    );
    await changeHandle(ada.account, 'ada-l', db);
    expect((await rowOf(ada.account.id)).institution).toEqual(expect.any(String));

    expect((await ask(ada.cookie, 'ada-l')).status).toBe(200);
    expect(await completeDueDeletions({ now: after(8) }, db)).toBe(1);

    const row = await rowOf(ada.account.id);
    expect(row.handle).toBe(`deleted-${ada.account.id.replace(/-/g, '').slice(0, 8)}`);
    expect(row).toMatchObject({
      displayName: 'Deleted user',
      institution: null,
      showInstitution: false,
      mentionMailOptIn: false,
      marketMailOptIn: false,
      userId: null,
    });
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect(row.deletionRequestedAt).toBeInstanceOf(Date);
    // Better Auth's rows: the user, its credential, sessions, keys, the mailed code, and the invite for the address.
    expect(await db.select().from(user).where(eq(user.id, ada.userId))).toEqual([]);
    expect(await db.select().from(credential).where(eq(credential.userId, ada.userId))).toEqual([]);
    expect(await db.select().from(session).where(eq(session.userId, ada.userId))).toEqual([]);
    expect(await db.select().from(apikey).where(eq(apikey.referenceId, ada.userId))).toEqual([]);
    expect(await db.select().from(verification)).toEqual([]);
    expect(await db.select().from(invites)).toEqual([]);
    // Former handles and follows are personal, and gone: neither handle leads anywhere, and both are free again.
    expect(await db.select().from(handleHistory).where(eq(handleHistory.accountId, ada.account.id))).toEqual([]);
    const follows = await db.execute(sql`select 1 from follows where account_id = ${ada.account.id}::uuid`);
    expect(follows.rows).toEqual([]);
    for (const old of [first, 'ada-l']) {
      expect((await api('GET', `/accounts/${old}`)).status, old).toBe(404);
      expect((await api('GET', `/handles/${old}`)).body.status, old).toBe('free');
    }
    // No sign-in is possible, and nothing is left on the account that names the person.
    expect((await signIn('ada@ethz.ch')).status).not.toBe(200);
    for (const text of [row.handle, row.displayName, row.institution ?? '']) {
      expect(text).not.toMatch(/ada|lovelace|ethz/i);
    }
  });

  it('F-360-AC16: moves no money: cash and positions stay, nothing is sold or burnt, the supply is the same', async () => {
    const maker = await makeTrader('maker');
    const bob = await personWithSession('bob');
    const carol = await makeTrader('carol');
    const market = await makeMarket(maker.id, 'ranked-market');
    await trade(bob.account.id, market.marketId, market.yes, 7_000_000n, 1_000_000_000n, null, db);
    await trade(carol.id, market.marketId, market.no, 3_000_000n, 1_000_000_000n, null, db);

    const supply = await totalBalance();
    const cash = await balanceOf(bob.account.id);
    const held = await db.select().from(positions).where(eq(positions.accountId, bob.account.id));
    expect(held.some((p) => p.sharesMicro === 7_000_000n)).toBe(true);
    const ledger = async () =>
      (
        await db.execute<{ n: string; sum: string }>(
          sql`select count(*)::text as n, coalesce(sum(delta_micro), 0)::text as sum from ledger_entries`,
        )
      ).rows[0];
    const ledgerBefore = await ledger();
    const makerBefore = await balanceOf(maker.id);

    expect((await ask(bob.cookie, 'bob')).status).toBe(200);
    expect(await completeDueDeletions({ now: after(8) }, db)).toBe(1);

    expect(await balanceOf(bob.account.id)).toBe(cash);
    expect(await db.select().from(positions).where(eq(positions.accountId, bob.account.id))).toEqual(held);
    expect(await totalBalance()).toBe(supply);
    expect(await balanceOf(maker.id)).toBe(makerBefore);
    // No ledger row was written: not a sale, not a burn, not a refund.
    expect(await ledger()).toEqual(ledgerBefore);
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it('F-360-AC16: what a market pays it later still credits the tombstone, and the supply is conserved', async () => {
    const maker = await makeTrader('maker');
    const bob = await personWithSession('bob');
    const market = await makeMarket(maker.id, 'pays-later');
    await trade(bob.account.id, market.marketId, market.yes, 7_000_000n, 1_000_000_000n, null, db);
    expect((await ask(bob.cookie, 'bob')).status).toBe(200);
    await completeDueDeletions({ now: after(8) }, db);
    const supply = await totalBalance();
    const cash = await balanceOf(bob.account.id);

    expect(await resolve(market.marketId, 'yes', null, db)).toBe(true);

    // One unit for each winning share, to the account that has no person any more.
    expect((await balanceOf(bob.account.id)) - cash).toBe(7_000_000n);
    expect((await rowOf(bob.account.id)).deletedAt).not.toBeNull();
    expect(await totalBalance()).toBe(supply);
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it('F-360-AC17: is off the ranking, the institution board and the search, and cannot be sent money', async () => {
    const ada = await personWithSession('ada');
    const bob = await personWithSession('bob');
    const asker = await personWithSession('asker');
    const rank = async (path = '/ranking') =>
      (await api('GET', path)).body.items.map((i: { handle: string }) => i.handle) as string[];
    const found = async (q: string) =>
      (await api('GET', `/accounts?q=${q}`, { cookie: asker.cookie })).body.items.map(
        (i: { handle: string }) => i.handle,
      ) as string[];
    const board = '/ranking?institution=Example%20University';
    const traders = async () =>
      (await api('GET', '/ranking/institutions')).body.items.find(
        (i: { name: string }) => i.name === 'Example University',
      )?.traders;
    expect(await rank()).toContain('ada');
    expect(await rank(board)).toContain('ada');
    expect(await traders()).toBe(3);
    expect(await found('ada')).toContain('ada');

    expect((await ask(ada.cookie, 'ada')).status).toBe(200);
    await completeDueDeletions({ now: after(8) }, db);

    const tombstone = (await rowOf(ada.account.id)).handle;
    for (const path of ['/ranking', board]) {
      const handles = await rank(path);
      expect(handles, path).toEqual(expect.arrayContaining(['bob', 'asker']));
      expect(handles, path).not.toContain('ada');
      expect(handles, path).not.toContain(tombstone);
    }
    expect(await traders()).toBe(2);
    for (const q of ['ada', 'deleted', 'Deleted']) expect(await found(q), q).toEqual([]);

    await expect(
      sendTransfer({ fromAccountId: bob.account.id, to: tombstone, amountMicro: TRANSFER_MIN_MICRO }, db),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('F-360-AC17: an institution is only the people who give it: it stays while one of them is left, and goes with the last', async () => {
    const ada = await personWithSession('ada');
    const bob = await personWithSession('bob');
    // A small institution of their own, shown by both.
    for (const person of [ada, bob]) {
      await db
        .update(accounts)
        .set({ institution: 'Pair College', showInstitution: true })
        .where(eq(accounts.id, person.account.id));
    }
    const listed = async () =>
      (await api('GET', '/ranking/institutions')).body.items.find((i: { name: string }) => i.name === 'Pair College');
    const board = async () =>
      (await api('GET', '/ranking?institution=Pair%20College')).body.items.map((i: { handle: string }) => i.handle);
    expect(await listed()).toMatchObject({ traders: 2 });

    expect((await ask(ada.cookie, 'ada')).status).toBe(200);
    // From the moment she asks, the institution's page counts one: the days before it is made are not counted in.
    expect((await api('GET', '/institutions/Pair%20College')).body).toMatchObject({ traders: 1 });
    await completeDueDeletions({ now: after(8) }, db);
    // The institution is not deleted: it is listed with the one left, whose board and place it still is.
    expect(await listed()).toMatchObject({ traders: 1 });
    expect(await board()).toEqual(['bob']);
    expect((await rowOf(bob.account.id)).institution).toBe('Pair College');
    // What was cleared is the deleted account's own field, nothing shared.
    expect((await rowOf(ada.account.id)).institution).toBeNull();

    expect((await ask(bob.cookie, 'bob')).status).toBe(200);
    await completeDueDeletions({ now: after(8) }, db);
    // No one gives it any more, so nothing lists it.
    expect(await listed()).toBeUndefined();
    expect(await board()).toEqual([]);
  });

  it('F-360-AC13: the links on the profile (#371) go with the person', async () => {
    const ada = await personWithSession('ada');
    const bob = await personWithSession('bob');
    await setProfileLinks(ada.account.id, { github: 'octocat', website: 'https://example.org/ada' }, db);
    await setProfileLinks(bob.account.id, { github: 'hubot' }, db);
    const linksOf = async (id: string) => await db.select().from(accountLinks).where(eq(accountLinks.accountId, id));
    expect(await linksOf(ada.account.id)).toHaveLength(2);

    expect((await ask(ada.cookie, 'ada')).status).toBe(200);
    await completeDueDeletions({ now: after(8) }, db);
    expect(await linksOf(ada.account.id)).toHaveLength(0);
    // Only hers: another person's stay.
    expect(await linksOf(bob.account.id)).toHaveLength(1);
  });

  it('F-360-AC18: what it wrote stays as "Deleted user"; its profile says it was deleted', async () => {
    const maker = await makeTrader('maker');
    const bob = await personWithSession('bob', 'Bob Builder');
    const first = bob.account.handle;
    const market = await makeMarket(maker.id, 'talked-about');
    const problemId = (await api('GET', `/markets/${market.marketId}`)).body.problem.id as string;
    await postComment({ problemId, accountId: bob.account.id, body: 'I think this is true.' }, db);
    const before = (await api('GET', `/problems/${problemId}/comments`)).body.comments;
    expect(before[0].author.displayName).toBe('Bob Builder');

    expect((await ask(bob.cookie, first)).status).toBe(200);
    await completeDueDeletions({ now: after(8) }, db);
    const tombstone = (await rowOf(bob.account.id)).handle;

    const comments = (await api('GET', `/problems/${problemId}/comments`)).body.comments;
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ body: 'I think this is true.' });
    expect(comments[0].author).toMatchObject({ handle: tombstone, displayName: 'Deleted user' });
    expect(JSON.stringify(comments)).not.toMatch(/builder/i);

    const profile = await api('GET', `/accounts/${tombstone}`);
    expect(profile.status).toBe(200);
    expect(profile.body).toMatchObject({ handle: tombstone, displayName: 'Deleted user', deleted: true });
    expect((await api('GET', '/accounts/maker')).body.deleted).toBe(false);
    // The name it had is no profile any more.
    expect((await api('GET', `/accounts/${first}`)).status).toBe(404);
  });

  it('F-360-AC18: old trades still show on the tape, anonymously', async () => {
    const maker = await makeTrader('maker');
    const bob = await personWithSession('bob');
    const market = await makeMarket(maker.id, 'tape');
    await trade(bob.account.id, market.marketId, market.yes, 4_000_000n, 1_000_000_000n, null, db);
    await trade(bob.account.id, market.marketId, market.no, 1_000_000n, 1_000_000_000n, null, db);
    const tape = async () => api('GET', `/markets/${market.marketId}/orders`);
    const before = (await tape()).body;
    expect(before.items).toHaveLength(2);

    expect((await ask(bob.cookie, 'bob')).status).toBe(200);
    await completeDueDeletions({ now: after(8) }, db);

    const now = await tape();
    expect(now.status).toBe(200);
    expect(now.body).toEqual(before);
    expect(JSON.stringify(now.body)).not.toMatch(/bob|deleted-/i);
  });

  it('F-360-AC18: its page says it was deleted, and offers neither money nor a ban', async () => {
    const asker = await personWithSession('asker');
    const admin = await personWithSession('boss');
    await asStaff(admin.account);
    const adminAccount = await setAdmin(admin.account, true, db);
    const bob = await personWithSession('bob', 'Bob Builder');
    const first = bob.account.handle;
    const { default: ProfilePage } = await import('@/app/u/[handle]/page');
    const page = async (handle: string, as: typeof viewer) => {
      viewer = as;
      return streamed(await ProfilePage({ params: Promise.resolve({ handle }), searchParams: Promise.resolve({}) }));
    };
    const askerView = { account: await rowOf(asker.account.id), isAdmin: false };
    const adminView = { account: adminAccount, isAdmin: true };

    // As it is while the account lives: money can be sent to it, and an admin can ban it.
    const live = await page(first, askerView);
    expect(live).toContain('Bob Builder');
    expect(live).toContain(`Send $𝕚 to @${first}`);
    expect(live).not.toContain('This account was deleted');
    expect(await page(first, adminView)).toContain('aria-label="Admin"');

    expect((await ask(bob.cookie, first)).status).toBe(200);
    await completeDueDeletions({ now: after(8) }, db);
    const tombstone = (await rowOf(bob.account.id)).handle;

    const gone = await page(tombstone, askerView);
    expect(gone).toContain('Deleted user');
    expect(gone).toContain('This account was deleted');
    expect(gone).not.toContain('Bob Builder');
    expect(gone).not.toContain('Send $𝕚 to');
    const adminSees = await page(tombstone, adminView);
    expect(adminSees).toContain('This account was deleted');
    expect(adminSees).not.toContain('aria-label="Admin"');
    // Its old handle is no page any more.
    await expect(page(first, askerView)).rejects.toThrow();
  });
});

describe('the address (#360)', () => {
  it('F-360-AC15: is kept as a keyed hash, not as the address', async () => {
    const ada = await deleted('ada', 'Ada', 'ada@ethz.ch');
    const rows = await db.select().from(deletedEmails);
    expect(rows).toHaveLength(1);
    expect(rows[0].emailHash).toBe(emailHash('ada@ethz.ch'));
    expect(rows[0].emailHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toMatch(/ethz|@/);
    expect(await isAddressDeleted('ada@ethz.ch')).toBe(true);
    expect(await isAddressDeleted('  ADA@ETHZ.CH ')).toBe(true);
    expect(await isAddressDeleted('bob@ethz.ch')).toBe(false);
    expect((await rowOf(ada.account.id)).deletedAt).not.toBeNull();
  });

  it('F-360-AC15: a sign-up with it is refused with a clear message, before any mail', async () => {
    await deleted('ada', 'Ada', 'ada@ethz.ch');
    for (const email of ['ada@ethz.ch', 'ADA@ethz.ch', 'Ada@Ethz.CH']) {
      const res = await api('POST', '/onboarding', { body: { email } });
      expect(res.status, email).toBe(422);
      expect(res.body.error.code).toBe('address_used');
      expect(res.body.error.message).toMatch(/was deleted/);
    }
    const link = await authCall('POST', '/sign-in/magic-link', { body: { email: 'ada@ethz.ch', callbackURL: '/' } });
    expect(link.status).toBe(422);
    const code = await api('POST', '/agent/code', { body: { email: 'ada@ethz.ch' } });
    expect(code.status).toBe(422);
    expect(code.body.error.code).toBe('address_used');
    await expect(requestAgentCode('ada@ethz.ch')).rejects.toMatchObject({ code: 'address_used' });
    expect(devOutbox().filter((m) => m.to === 'ada@ethz.ch')).toEqual([]);
  });

  it('F-360-AC15: not even a user made some other way gets an account or a starting grant', async () => {
    await deleted('ada', 'Ada', 'ada@ethz.ch');
    const supply = await totalBalance();
    const accountsBefore = (await db.select().from(accounts)).length;
    // Better Auth's own `user.create` hook is the last word...
    const ctx = await getAuth().$context;
    await expect(
      ctx.internalAdapter.createUser({ email: 'ada@ethz.ch', name: 'Ada', emailVerified: true }, { method: 'signup' }),
    ).rejects.toThrow();
    // ...and the step that makes the account and its grant is another, for a user that exists anyway.
    const id = randomUUID();
    await db.insert(user).values({ id, name: 'Ada', email: 'ada@ethz.ch', emailVerified: true });
    await expect(ensureAccountForUser({ id, name: 'Ada', email: 'ada@ethz.ch' })).rejects.toMatchObject({
      status: 422,
      code: 'address_used',
    });
    expect(await totalBalance()).toBe(supply);
    expect((await db.select().from(accounts)).length).toBe(accountsBefore);
  });

  it('F-360-AC15: another address signs up as usual, with the starting grant', async () => {
    await deleted('ada', 'Ada', 'ada@ethz.ch');
    expect((await api('POST', '/onboarding', { body: { email: 'bob@ethz.ch' } })).status).toBe(202);
    const mail = devOutbox().findLast((m) => m.to === 'bob@ethz.ch');
    expect(mail).toBeDefined();
    const otp = /\b(\d{6})\b/.exec(mail!.text)![1];
    const verified = await authCall('POST', '/email-otp/verify-email', { body: { email: 'bob@ethz.ch', otp } });
    expect(verified.status).toBe(200);
    // The account comes with the session's first use.
    const me = await api('GET', '/me', { cookie: cookieFrom(verified) });
    expect(me.status).toBe(200);
    expect(me.body.balanceMicro).toBe(STARTING_MICRO.toString());
  });
});
