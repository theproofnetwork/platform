/**
 * Issue #244: admins are accounts with `is_admin`, set against the database, not a list of addresses in a setting.
 * A signed-in session of one gets the `admin` scope and the account shows the official tick; alarms go to their
 * confirmed addresses. Against a real Postgres. Only an address at qedmarket.com can belong to one (#335), which
 * `asStaff` gives them.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { user as authUser } from '@/db/auth-schema';
import { accounts } from '@/db/schema';
import { adminAddresses, setAdmin } from '@/server/admins';
import { banAccount } from '@/server/bans';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { OperatorAlarms } from '@/server/verification/alarms';
import { SEED_ACCOUNTS, upsertSeedAccount } from '../../scripts/seed-accounts';
import { api, authCall, cookieFrom, personWithToken } from './api-client';
import { asStaff, closePool, db, makeMarket, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
  clearDevOutbox();
}, 60_000);

afterAll(closePool);

/**
 * The seed's `dev` account signed in with its password; `dev` starts as an ordinary trader. It opens a market, so it
 * has a public profile that shows the tick or not.
 */
async function devSession() {
  const account = await upsertSeedAccount('dev', 'seed-password-long', db);
  await makeMarket(account.id, 'two-plus-two');
  const res = await authCall('POST', '/sign-in/email', {
    body: { email: SEED_ACCOUNTS.dev.email, password: 'seed-password-long' },
  });
  expect(res.status).toBe(200);
  return { account, cookie: cookieFrom(res) };
}

const scopesOf = async (cookie: string) => (await api('GET', '/me', { cookie })).body.scopes as string[];
const tickOf = async (handle: string) => (await api('GET', `/accounts/${handle}`)).body.official as boolean;

describe('admins in the database (#244)', () => {
  it('F-244-AC1: a session of an admin account has the admin scope and the tick; a non-admin has neither', async () => {
    const { account, cookie } = await devSession();
    expect(await scopesOf(cookie)).not.toContain('admin');
    expect(await tickOf(account.handle)).toBe(false);
    expect((await api('GET', `/accounts/${account.handle}/ban`, { cookie })).status).toBe(403);

    await asStaff(account);
    await setAdmin(account, true, db);
    expect(await scopesOf(cookie)).toContain('admin');
    expect(await tickOf(account.handle)).toBe(true);
    expect((await api('GET', `/accounts/${account.handle}/ban`, { cookie })).status).toBe(200);
  });

  it('F-244-AC2: revoking takes both away, on the session already signed in', async () => {
    const { account, cookie } = await devSession();
    await asStaff(account);
    await setAdmin(account, true, db);
    expect(await scopesOf(cookie)).toContain('admin');
    await setAdmin(account, false, db);
    expect(await scopesOf(cookie)).not.toContain('admin');
    expect(await tickOf(account.handle)).toBe(false);
    expect((await api('GET', `/accounts/${account.handle}/ban`, { cookie })).status).toBe(403);
  });

  it('F-244-AC3: an admin’s API key never gets the admin scope from it', async () => {
    const alice = await personWithToken('alice', ['read', 'trade']);
    await asStaff(alice.account);
    await setAdmin(alice.account, true, db);
    const me = await api('GET', '/me', { token: alice.token });
    expect(me.body.scopes).not.toContain('admin');
    expect((await api('GET', `/accounts/${alice.account.handle}/ban`, { token: alice.token })).status).toBe(403);
  });

  it('F-244-AC4: alarms go to the confirmed addresses of admins who aren’t banned, read when raised', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    const alarms = new OperatorAlarms(() => adminAddresses(db), 'https://qedmarket.test');
    await alarms.raise({ kind: 'node_failing', message: 'nobody yet' });
    expect(devOutbox()).toHaveLength(0);

    for (const p of [alice, bob, carol]) {
      await asStaff(p.account);
      await setAdmin(p.account, true, db);
    }
    // Bob is banned, carol's address isn't confirmed: neither gets alarms.
    await db
      .update(accounts)
      .set({ bannedAt: new Date(), banReason: 'x', bannedBy: alice.account.id })
      .where(eq(accounts.id, bob.account.id));
    await db.update(authUser).set({ emailVerified: false }).where(eq(authUser.id, carol.account.userId!));
    expect(await adminAddresses(db)).toEqual(['alice@qedmarket.com']);

    await alarms.raise({ kind: 'node_failing', message: 'now alice' });
    expect(devOutbox().map((m) => m.to)).toEqual(['alice@qedmarket.com']);
  });

  it('F-244-AC5: a ban that would leave no admin who isn’t banned is refused', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await asStaff(alice.account);
    await asStaff(bob.account);
    await setAdmin(alice.account, true, db);
    await expect(banAccount({ handle: 'alice', reason: 'x', by: bob.account }, db)).rejects.toMatchObject({
      status: 409,
    });
    // With a second admin, it goes through.
    await setAdmin(bob.account, true, db);
    expect((await banAccount({ handle: 'alice', reason: 'x', by: bob.account }, db)).banned).toBe(true);
  });
});
