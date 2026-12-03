/**
 * Issue #336: the ranking's trader filter. Against a real Postgres: `ranking({ trader })` keeps the traders whose
 * handle or name has the words, each at the rank it has among everyone.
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

async function buy(token: string, marketId: string, outcome: 'yes' | 'no', sharesMicro: string) {
  const res = await api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome, sharesMicro, maxCostMicro: '1000000000' },
  });
  expect(res.status).toBe(201);
}

/** bob, dave, erin and carol in one resolved market: NO wins, so bob leads, then dave, erin, and carol is last. */
async function field() {
  const alice = await personWithToken('alice');
  const bob = await personWithToken('bob');
  const carol = await personWithToken('carol');
  const dave = await personWithToken('dave');
  const erin = await personWithToken('erin');
  await db.update(accounts).set({ displayName: 'David Müller' }).where(eq(accounts.id, dave.account.id));
  const m = await makeMarket(alice.account.id, 'won', 'Won one');
  await buy(bob.token, m.marketId, 'no', '7000000');
  await buy(dave.token, m.marketId, 'no', '4000000');
  await buy(erin.token, m.marketId, 'no', '2000000');
  await buy(carol.token, m.marketId, 'yes', '3000000');
  await resolve(m.marketId, 'no', null, db);
  return { alice, bob, carol, dave, erin };
}

const all = () => ranking({ limit: 100, agents: true });
const handles = (rows: { handle: string }[]) => rows.map((r) => r.handle);

describe('the ranking’s trader filter (#336)', () => {
  it('F-336-AC4: keeps the traders whose handle or name has the words, at the rank they have among everyone', async () => {
    await field();
    const everyone = await all();
    const rankOf = (h: string) => everyone.find((r) => r.handle === h)!.rank;
    expect(rankOf('dave')).toBeGreaterThan(1);

    const byHandle = await ranking({ limit: 100, agents: true, trader: 'dave' });
    expect(handles(byHandle)).toEqual(['dave']);
    expect(byHandle[0].rank).toBe(rankOf('dave'));

    // The name, in any case and without the accent.
    const byName = await ranking({ limit: 100, agents: true, trader: 'MULLER david' });
    expect(handles(byName)).toEqual(['dave']);
    expect(byName[0].rank).toBe(rankOf('dave'));
  });

  it('F-336-AC4: the others keep their order, and nothing typed, or only spaces, is everyone', async () => {
    await field();
    const everyone = await all();
    const withE = await ranking({ limit: 100, agents: true, trader: 'e' });
    expect(handles(withE)).toEqual(handles(everyone).filter((h) => h.includes('e')));
    expect(withE.map((r) => r.rank)).toEqual(withE.map((r) => everyone.find((e) => e.handle === r.handle)!.rank));
    expect(await ranking({ limit: 100, agents: true, trader: '   ' })).toEqual(everyone);
    expect(await ranking({ limit: 100, agents: true, trader: '' })).toEqual(everyone);
    expect(await ranking({ limit: 100, agents: true, trader: 'nobody by that name' })).toEqual([]);
  });

  it('F-336-AC5: the limit counts the traders found, not everyone above them', async () => {
    await field();
    const withE = await ranking({ limit: 100, agents: true, trader: 'e' });
    expect(withE.length).toBeGreaterThan(1);
    const first = await ranking({ limit: 1, agents: true, trader: 'e' });
    expect(first).toEqual(withE.slice(0, 1));
    // Without the filter the limit still counts ranks.
    expect(handles(await ranking({ limit: 2, agents: true }))).toEqual(handles(await all()).slice(0, 2));
  });

  it('F-336-AC6: the viewer’s own row comes only when it matches too', async () => {
    const { bob, dave } = await field();
    const mine = await ranking({ limit: 100, agents: true, trader: 'dave', viewer: bob.account.id });
    expect(handles(mine)).toEqual(['dave']);
    const own = await ranking({ limit: 100, agents: true, trader: 'bob', viewer: bob.account.id });
    expect(handles(own)).toEqual(['bob']);
    expect(own[0].listed).toBe(true);
    // An agent left out of the list, looking: its row shows when it matches, and not when it doesn't.
    await db.update(accounts).set({ isBot: true }).where(eq(accounts.id, dave.account.id));
    const asAgent = await ranking({ limit: 100, agents: false, trader: 'dave', viewer: dave.account.id });
    expect(asAgent).toMatchObject([{ handle: 'dave', listed: false }]);
    expect(await ranking({ limit: 100, agents: false, trader: 'erin', viewer: dave.account.id })).toMatchObject([
      { handle: 'erin' },
    ]);
  });
});
