/**
 * Issue #239: an institution's board on the ranking, for those who choose to show their institution. Against a real
 * Postgres.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts } from '@/db/schema';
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

async function show(p: Person, on = true) {
  expect((await api('PATCH', '/me', { token: p.token, body: { showInstitution: on } })).status).toBe(200);
}

async function at(p: Person, institution: string) {
  await db.update(accounts).set({ institution }).where(eq(accounts.id, p.account.id));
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
  const m = await makeMarket(alice.account.id, 'won', 'Won one');
  await buy(bob.token, m.marketId, 'no', '7000000');
  await buy(dave.token, m.marketId, 'no', '4000000');
  await buy(erin.token, m.marketId, 'no', '2000000');
  await buy(carol.token, m.marketId, 'yes', '3000000');
  for (const p of [bob, carol, dave, erin]) await comment(p.token, m.marketId);
  await resolve(m.marketId, 'no', null, db);
  return { bob, carol, dave, erin };
}

describe('institution boards (#239)', () => {
  it('F-239-AC1: showInstitution is off for a new account, and set through PATCH /me', async () => {
    const alice = await personWithToken('alice');
    expect((await api('GET', '/me', { token: alice.token })).body.showInstitution).toBe(false);
    const on = await api('PATCH', '/me', { token: alice.token, body: { showInstitution: true } });
    expect(on.status).toBe(200);
    expect(on.body.showInstitution).toBe(true);
    // Only that setting changes.
    expect(on.body.proLayout).toBe(false);
    expect(on.body.mentionMailOptIn).toBe(true);
    expect((await api('GET', '/me', { token: alice.token })).body.showInstitution).toBe(true);
    expect((await api('PATCH', '/me', { token: alice.token, body: { showInstitution: false } })).body).toMatchObject({
      showInstitution: false,
    });
    expect((await api('PATCH', '/me', { token: alice.token, body: { showInstitution: 'yes' } })).status).toBe(400);
  });

  it('F-239-AC2: a row names its institution only when the account shows it', async () => {
    const { bob, dave } = await field();
    await show(bob);
    await show(dave);
    const res = await api('GET', '/ranking');
    expect(res.status).toBe(200);
    expect(res.body.institution).toBeNull();
    const by = Object.fromEntries(
      (res.body.items as { handle: string; institution: string | null }[]).map((i) => [i.handle, i.institution]),
    );
    expect(by).toEqual({ bob: 'Example University', dave: 'ETH Zurich', erin: null, carol: null });
  });

  it('F-239-AC3: ?institution= ranks only that institution’s accounts that show it, among themselves', async () => {
    const { bob, carol, dave, erin } = await field();
    for (const p of [carol, dave, erin]) await show(p);
    // Bob is at Example University but hides it: not on its board, and the others move up.
    const res = await api('GET', '/ranking?institution=Example%20University');
    expect(res.status).toBe(200);
    expect(res.body.institution).toBe('Example University');
    expect(res.body.items.map((i: { rank: number; handle: string }) => [i.rank, i.handle])).toEqual([
      [1, 'erin'],
      [2, 'carol'],
    ]);
    expect(
      (await api('GET', '/ranking?institution=ETH%20Zurich')).body.items.map((i: { handle: string }) => i.handle),
    ).toEqual(['dave']);
    // An institution no one shows looks like one that doesn't exist.
    expect((await api('GET', '/ranking?institution=Nowhere')).body.items).toEqual([]);
    // The viewer's own row on its own institution's board, unlisted while hidden; never on another's.
    const mine = await ranking({ limit: 100, agents: true, institution: 'Example University', viewer: bob.account.id });
    expect(mine.map((r) => [r.handle, r.listed])).toEqual([
      ['bob', false],
      ['erin', true],
      ['carol', true],
    ]);
    expect(mine.find((r) => r.handle === 'bob')?.institution).toBeNull();
    const theirs = await ranking({ limit: 100, agents: true, institution: 'ETH Zurich', viewer: bob.account.id });
    expect(theirs.map((r) => r.handle)).toEqual(['dave']);
  });

  it('F-239-AC4: GET /ranking/institutions lists the institutions some account on the ranking shows', async () => {
    const { bob, carol, dave } = await field();
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([]);
    await show(bob);
    await show(carol);
    await show(dave);
    // Someone who shows an institution but isn't on the ranking adds nothing.
    const zed = await personWithToken('zed');
    await at(zed, 'Hidden College');
    await show(zed);
    const res = await api('GET', '/ranking/institutions');
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      { name: 'Example University', traders: 2 },
      { name: 'ETH Zurich', traders: 1 },
    ]);
    // Turned off again, it goes.
    await show(dave, false);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([
      { name: 'Example University', traders: 2 },
    ]);
  });
});
