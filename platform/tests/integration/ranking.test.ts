import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts } from '@/db/schema';
import { coarseNearestMicro, coarseStakeMicro } from '@/lib/stake';
import { resolve, trade } from '@/server/engine';
import { accountNetWorth, ranking } from '@/server/views';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

/** Issues #77 and #262: the header bar's Ranking. */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

async function buy(token: string, marketId: string, outcome: 'yes' | 'no', sharesMicro: string) {
  const res = await api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome, sharesMicro, maxCostMicro: '1000000000' },
  });
  expect(res.status).toBe(201);
}

/** What the account earned, as the navbar counts it: net worth minus what it was given. */
async function earned(handle: string): Promise<bigint> {
  const [a] = await db.select().from(accounts).where(eq(accounts.handle, handle));
  const { netWorthMicro, fundedMicro } = await accountNetWorth(a, db);
  return netWorthMicro - fundedMicro;
}

const signed = coarseNearestMicro;

describe('the ranking', () => {
  it('#262, #356: lists every account with what it earned, unrealised gains included, with no public activity needed', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    await personWithToken('idle');
    const won = await makeMarket(alice.account.id, 'won', 'Won one');
    const open = await makeMarket(alice.account.id, 'open', 'Still open');

    await buy(bob.token, won.marketId, 'no', '7000000');
    await buy(carol.token, won.marketId, 'yes', '3000000');
    // Bob's position in a market still trading counts, at what it would sell for now.
    await buy(bob.token, open.marketId, 'yes', '5000000');
    await resolve(won.marketId, 'no', null, db);

    const res = await api('GET', '/ranking');
    expect(res.status).toBe(200);
    const items = res.body.items as { rank: number; handle: string; profitMicro: string }[];
    // Everyone is listed: the idle account and the markets' creator too, though none of them commented.
    expect(items.map((i) => i.handle).sort()).toEqual(['alice', 'bob', 'carol', 'idle']);
    expect(items.map((i) => i.rank)).toEqual([1, 2, 3, 4]);
    for (const i of items) expect(BigInt(i.profitMicro)).toBe(signed(await earned(i.handle)));
    const bob1 = items.find((i) => i.handle === 'bob')!;
    expect(BigInt(bob1.profitMicro)).toBeGreaterThan(0n);
    // Never a balance, or a count of trades or markets (the user, on #78).
    expect(Object.keys(items[0]).sort()).toEqual([
      'displayName',
      'handle',
      'institution',
      'institutionHidden',
      'institutionHiddenReason',
      'isBot',
      'netWorthMicro',
      'official',
      'openedMarkets',
      'profitMicro',
      'proofs',
      'rank',
      'realisedMicro',
      'url',
      'volumeMicro',
      'winRate',
    ]);
  });

  it('I77-AC2, F-356-AC1/AC2: has realised profit, win rate, volume and proofs, and sorts by any of them either way', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    const won = await makeMarket(alice.account.id, 'won', 'Won one');
    const open = await makeMarket(alice.account.id, 'open', 'Still open');
    await buy(bob.token, won.marketId, 'no', '7000000');
    await buy(carol.token, won.marketId, 'yes', '3000000');
    for (let i = 0; i < 3; i++) await buy(carol.token, open.marketId, 'yes', '1000000');
    await resolve(won.marketId, 'no', null, db);

    const byRealised = (await api('GET', '/ranking?sort=realised')).body;
    expect(byRealised).toMatchObject({ sort: 'realised', order: 'desc' });
    // Bob won the resolved market, carol lost it; alice traded in none: no realised profit, last.
    expect(byRealised.items.map((i: { handle: string }) => i.handle)).toEqual(['bob', 'carol', 'alice']);
    const bob1 = byRealised.items.find((i: { handle: string }) => i.handle === 'bob');
    expect(bob1).toMatchObject({ winRate: 1, proofs: 0 });
    expect(BigInt(bob1.realisedMicro)).toBeGreaterThan(0n);
    const carol1 = byRealised.items.find((i: { handle: string }) => i.handle === 'carol');
    expect(carol1).toMatchObject({ winRate: 0 });
    // Only the resolved market counts: carol's buys in the open one don't move her realised profit.
    expect(BigInt(carol1.realisedMicro)).toBeLessThan(0n);
    expect(byRealised.items.find((i: { handle: string }) => i.handle === 'alice').realisedMicro).toBeNull();
    // Earned and return are no orders any more (#356).
    expect((await api('GET', '/ranking?sort=profit')).status).toBe(400);
    expect((await api('GET', '/ranking?sort=roi')).status).toBe(400);
    // Her volume counts the market still trading too.
    expect(BigInt(carol1.volumeMicro)).toBeGreaterThan(0n);
    expect((await api('GET', '/ranking?sort=trades')).status).toBe(400);

    // Without a resolved market there is no win rate: alice comes last either way. Ties go by handle.
    const byWins = (await api('GET', '/ranking?sort=winRate')).body.items;
    expect(byWins.map((i: { handle: string }) => i.handle)).toEqual(['bob', 'carol', 'alice']);
    const fewest = (await api('GET', '/ranking?sort=winRate&order=asc')).body.items;
    expect(fewest.map((i: { handle: string }) => i.handle)).toEqual(['carol', 'bob', 'alice']);
    expect((await api('GET', '/ranking?sort=balance')).status).toBe(400);
  });

  it('F-357-AC1: each row says how many markets the account opened, and sort=opened orders by it', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await personWithToken('carol');
    await makeMarket(alice.account.id, 'one', 'One');
    await makeMarket(alice.account.id, 'two', 'Two');
    await makeMarket(bob.account.id, 'three', 'Three');
    const res = await api('GET', '/ranking?sort=opened');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sort: 'opened', order: 'desc' });
    const items = res.body.items as { handle: string; openedMarkets: number }[];
    expect(items.map((i) => [i.handle, i.openedMarkets])).toEqual([
      ['alice', 2],
      ['bob', 1],
      ['carol', 0],
    ]);
  });

  it('#78: the viewer sees its own row past the cut, and unlisted only where agents are left out', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    const won = await makeMarket(alice.account.id, 'won', 'Won one');
    await buy(bob.token, won.marketId, 'no', '7000000');
    await buy(carol.token, won.marketId, 'yes', '3000000');
    await resolve(won.marketId, 'no', null, db);

    const all = await ranking({ limit: 500, agents: true });
    expect(all.every((r) => r.listed)).toBe(true);
    expect(all[0].handle).toBe('bob');
    const cut = await ranking({ limit: 1, agents: true, viewer: carol.account.id });
    expect(cut.map((r) => r.handle)).toEqual(['bob', 'carol']);
    expect(cut[1].rank).toBe(all.findIndex((r) => r.handle === 'carol') + 1);
    // The API has no viewer and no such field.
    const res = await api('GET', '/ranking', { token: bob.token });
    expect(res.body.items[0]).not.toHaveProperty('listed');
  });
});

describe('agent trades (#262)', () => {
  it('marks every trade sent with an API key as an agent’s on the tape and its page, never who made it', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const m = await makeMarket(alice.account.id, 'm', 'A market');
    await buy(bob.token, m.marketId, 'yes', '1000000');
    const [yes] = (await api('GET', `/markets/${m.marketId}`)).body.outcomes.filter(
      (o: { label: string }) => o.label === 'yes',
    );
    // Bob in his browser: a session.
    await trade(bob.account.id, m.marketId, yes.id, 1_000_000n, 1_000_000_000n, null, db, 'web');
    const tape = (await api('GET', `/markets/${m.marketId}/orders`)).body.items as { id: string; agent: boolean }[];
    expect(tape.map((t) => t.agent)).toEqual([true, false]);
    const page = (await api('GET', `/trades/${tape[0].id}`)).body;
    expect(page.agent).toBe(true);
    expect(page).not.toHaveProperty('handle');
  });
});
