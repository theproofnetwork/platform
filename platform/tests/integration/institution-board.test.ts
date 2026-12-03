/**
 * Issue #239: an institution's board on the ranking; since #262 every account is on it. Against a real
 * Postgres.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, settings } from '@/db/schema';
import { INSTITUTION_MIN_ACCOUNTS_KEY } from '@/server/settings';
import { resolve } from '@/server/engine';
import { ranking } from '@/server/views';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

type Person = Awaited<ReturnType<typeof personWithToken>>;

async function buy(token: string, marketId: string, outcome: 'yes' | 'no', sharesMicro: string) {
  const res = await api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome, sharesMicro, maxCostMicro: '1000000000' },
  });
  expect(res.status).toBe(201);
}

async function comment(token: string, marketId: string) {
  const problemId = (await api('GET', `/markets/${marketId}`)).body.problem.id;
  expect((await api('POST', `/problems/${problemId}/comments`, { token, body: { body: 'hi' } })).status).toBe(201);
}

async function at(p: Person, institution: string) {
  await db.update(accounts).set({ institution }).where(eq(accounts.id, p.account.id));
}

/** An admin's setting (#370), straight in the table: an institution is shown once at least `n` accounts are from it. */
async function minimum(n: number) {
  await db
    .insert(settings)
    .values({ key: INSTITUTION_MIN_ACCOUNTS_KEY, value: n })
    .onConflictDoUpdate({ target: settings.key, set: { value: n } });
}

/** `n` more confirmed accounts at `institution` that don't trade: a bigger institution, as the board's tests need. */
async function crowd(institution: string, prefix: string, n: number) {
  const made = [];
  for (let i = 0; i < n; i++) {
    const p = await personWithToken(`${prefix}${i}`);
    await at(p, institution);
    made.push(p.account.handle);
  }
  return made;
}

/**
 * Four traders in one resolved market, all with a public profile: bob and carol at Example University, dave at ETH
 * Zurich, erin at Example University too. NO wins, so bob (most NO) leads, then dave, then erin; carol lost.
 */
async function field() {
  const alice = await personWithToken('alice');
  const bob = await personWithToken('bob');
  const carol = await personWithToken('carol');
  const dave = await personWithToken('dave');
  const erin = await personWithToken('erin');
  await at(dave, 'ETH Zurich');
  // Example University: alice, bob, carol, erin and 2 more; ETH Zurich: dave and 5 more. Both shown (#343).
  const exampleCrowd = await crowd('Example University', 'ex', 2);
  const ethCrowd = await crowd('ETH Zurich', 'eth', 5);
  const m = await makeMarket(alice.account.id, 'won', 'Won one');
  await buy(bob.token, m.marketId, 'no', '7000000');
  await buy(dave.token, m.marketId, 'no', '4000000');
  await buy(erin.token, m.marketId, 'no', '2000000');
  await buy(carol.token, m.marketId, 'yes', '3000000');
  for (const p of [bob, carol, dave, erin]) await comment(p.token, m.marketId);
  await resolve(m.marketId, 'no', null, db);
  return { bob, carol, dave, erin, exampleCrowd, ethCrowd };
}

describe('institution boards (#239)', () => {
  it('F-239-AC1, #370: showInstitution is on for a new account, and set through PATCH /me', async () => {
    const alice = await personWithToken('alice');
    expect((await api('GET', '/me', { token: alice.token })).body.showInstitution).toBe(true);
    const off = await api('PATCH', '/me', { token: alice.token, body: { showInstitution: false } });
    expect(off.status).toBe(200);
    expect(off.body.showInstitution).toBe(false);
    // Only that setting changes.
    expect(off.body.proLayout).toBe(false);
    expect(off.body.mentionMailOptIn).toBe(true);
    expect((await api('GET', '/me', { token: alice.token })).body.showInstitution).toBe(false);
    expect((await api('PATCH', '/me', { token: alice.token, body: { showInstitution: true } })).body).toMatchObject({
      showInstitution: true,
    });
    expect((await api('PATCH', '/me', { token: alice.token, body: { showInstitution: 'yes' } })).status).toBe(400);
  });

  it('F-239-AC2, #262, #370: every row names its institution, as every account shows it unless it turned showInstitution off', async () => {
    await field();
    const res = await api('GET', '/ranking');
    expect(res.status).toBe(200);
    expect(res.body.institution).toBeNull();
    const by = Object.fromEntries(
      (res.body.items as { handle: string; institution: string | null }[]).map((i) => [i.handle, i.institution]),
    );
    expect(by).toMatchObject({
      alice: 'Example University',
      bob: 'Example University',
      dave: 'ETH Zurich',
      erin: 'Example University',
      carol: 'Example University',
    });
  });

  it('F-239-AC3, #262: ?institution= ranks all of that institution’s accounts, among themselves', async () => {
    const { bob, exampleCrowd, ethCrowd } = await field();
    const res = await api('GET', '/ranking?institution=Example%20University');
    expect(res.status).toBe(200);
    expect(res.body.institution).toBe('Example University');
    const handles = res.body.items.map((i: { handle: string }) => i.handle);
    expect(handles.sort()).toEqual(['alice', 'bob', 'carol', 'erin', ...exampleCrowd].sort());
    expect(res.body.items.map((i: { rank: number }) => i.rank)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(
      (await api('GET', '/ranking?institution=ETH%20Zurich')).body.items
        .map((i: { handle: string }) => i.handle)
        .sort(),
    ).toEqual(['dave', ...ethCrowd].sort());
    expect((await api('GET', '/ranking?institution=Nowhere')).body.items).toEqual([]);
    // The viewer's own row is listed on its own board; never on another's.
    const mine = await ranking({ limit: 100, agents: true, institution: 'Example University', viewer: bob.account.id });
    expect(mine.find((r) => r.handle === 'bob')).toMatchObject({ listed: true, institution: 'Example University' });
    const theirs = await ranking({ limit: 100, agents: true, institution: 'ETH Zurich', viewer: bob.account.id });
    expect(theirs.map((r) => r.handle).sort()).toEqual(['dave', ...ethCrowd].sort());
  });

  it('F-336-AC5: several institutions rank the accounts from any of them, among themselves', async () => {
    const { bob, exampleCrowd, ethCrowd } = await field();
    const both = await ranking({ limit: 100, agents: true, institution: ['Example University', 'ETH Zurich'] });
    expect(both.map((r) => r.handle).sort()).toEqual(
      ['alice', 'bob', 'carol', 'dave', 'erin', ...exampleCrowd, ...ethCrowd].sort(),
    );
    // Ranked among themselves, from 1: the same order as everyone, as nobody else trades.
    const everyone = await ranking({ limit: 100, agents: true });
    expect(both.map((r) => r.rank)).toEqual(both.map((_, i) => i + 1));
    expect(both.slice(0, 4).map((r) => r.handle)).toEqual(everyone.slice(0, 4).map((r) => r.handle));
    // One in a list is that institution's board.
    expect(await ranking({ limit: 100, agents: true, institution: ['ETH Zurich'] })).toEqual(
      await ranking({ limit: 100, agents: true, institution: 'ETH Zurich' }),
    );
    // An institution that isn't shown (#343, #370: under the minimum), or isn't one, adds nobody, and an empty list is everyone.
    await minimum(3);
    const zed = await personWithToken('zed');
    await at(zed, 'Hidden College');
    const withHidden = await ranking({
      limit: 100,
      agents: true,
      institution: ['ETH Zurich', 'Hidden College', 'Nowhere'],
    });
    expect(withHidden.map((r) => r.handle).sort()).toEqual(['dave', ...ethCrowd].sort());
    expect(await ranking({ limit: 100, agents: true, institution: [] })).toEqual(
      await ranking({ limit: 100, agents: true }),
    );
    // The viewer's own row comes when it is from one of them, and not when it isn't.
    const mine = await ranking({
      limit: 100,
      agents: true,
      institution: ['ETH Zurich', 'Hidden College'],
      viewer: bob.account.id,
    });
    expect(mine.map((r) => r.handle)).not.toContain('bob');
    expect(
      (
        await ranking({
          limit: 100,
          agents: true,
          institution: ['ETH Zurich', 'Example University'],
          viewer: bob.account.id,
        })
      ).map((r) => r.handle),
    ).toContain('bob');
  });

  it('F-239-AC4, #262, #343, #370: GET /ranking/institutions lists every institution at least the minimum of accounts are from', async () => {
    await field();
    await minimum(3);
    const zed = await personWithToken('zed');
    await at(zed, 'Hidden College');
    const res = await api('GET', '/ranking/institutions');
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      { name: 'ETH Zurich', traders: 6 },
      { name: 'Example University', traders: 6 },
    ]);
    // A minimum of 1 shows the lone account's institution too, last.
    await minimum(1);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([
      { name: 'ETH Zurich', traders: 6 },
      { name: 'Example University', traders: 6 },
      { name: 'Hidden College', traders: 1 },
    ]);
  });
});
