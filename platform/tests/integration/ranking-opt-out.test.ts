/**
 * Issue #260: "Show me on the ranking", on by default. Turned off, the account is left out of the ranking, its
 * institution's board and the institutions' counts; only it sees its own row. Against a real Postgres.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts } from '@/db/schema';
import { ranking } from '@/server/views';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

type Person = Awaited<ReturnType<typeof personWithToken>>;

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

async function trade(p: Person, marketId: string) {
  const res = await api('POST', `/markets/${marketId}/orders`, {
    token: p.token,
    body: { outcome: 'yes', sharesMicro: '2000000', maxCostMicro: '1000000000' },
  });
  expect(res.status).toBe(201);
  const problemId = (await api('GET', `/markets/${marketId}`)).body.problem.id;
  expect((await api('POST', `/problems/${problemId}/comments`, { token: p.token, body: { body: 'hi' } })).status).toBe(
    201,
  );
}

async function showOnRanking(p: Person, on: boolean) {
  const res = await api('PATCH', '/me', { token: p.token, body: { showOnRanking: on } });
  expect(res.status).toBe(200);
  expect(res.body.showOnRanking).toBe(on);
}

const handles = async (path: string) => (await api('GET', path)).body.items.map((i: { handle: string }) => i.handle);

/** Bob and carol at Example University, showing it; both traded and commented in one open market. */
async function field() {
  const alice = await personWithToken('alice');
  const bob = await personWithToken('bob');
  const carol = await personWithToken('carol');
  await db
    .update(accounts)
    .set({ institution: 'Example University', showInstitution: true })
    .where(eq(accounts.handle, 'bob'));
  await db
    .update(accounts)
    .set({ institution: 'Example University', showInstitution: true })
    .where(eq(accounts.handle, 'carol'));
  const m = await makeMarket(alice.account.id, 'open', 'Still open');
  await trade(bob, m.marketId);
  await trade(carol, m.marketId);
  return { bob, carol };
}

describe('leaving the ranking (#260)', () => {
  it('F-260-AC1: showOnRanking is on for a new account, and set through PATCH /me', async () => {
    const alice = await personWithToken('alice');
    expect((await api('GET', '/me', { token: alice.token })).body.showOnRanking).toBe(true);
    await showOnRanking(alice, false);
    expect((await api('GET', '/me', { token: alice.token })).body.showOnRanking).toBe(false);
    await showOnRanking(alice, true);
  });

  it('F-260-AC2: turned off, the account is on no ranking and no board, and not counted; back on, it is', async () => {
    const { bob } = await field();
    expect(await handles('/ranking')).toEqual(['bob', 'carol']);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([
      { name: 'Example University', traders: 2 },
    ]);

    await showOnRanking(bob, false);
    expect(await handles('/ranking')).toEqual(['carol']);
    expect(await handles('/ranking?institution=Example%20University')).toEqual(['carol']);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([
      { name: 'Example University', traders: 1 },
    ]);
    // Its profile doesn't change.
    expect((await api('GET', '/accounts/bob')).status).toBe(200);

    await showOnRanking(bob, true);
    expect(await handles('/ranking')).toEqual(['bob', 'carol']);
  });

  it('F-260-AC3: the account still sees its own row, not listed', async () => {
    const { bob } = await field();
    await showOnRanking(bob, false);
    const own = await ranking({ limit: 100, agents: true, viewer: bob.account.id });
    expect(own.map((r) => [r.handle, r.listed])).toEqual([
      ['bob', false],
      ['carol', true],
    ]);
    // Everyone else's view leaves it out.
    expect((await ranking({ limit: 100, agents: true })).map((r) => r.handle)).toEqual(['carol']);
  });
});
