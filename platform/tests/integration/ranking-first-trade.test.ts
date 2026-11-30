/**
 * Issue #257: a trader is on the ranking from the first trade, in any market, not only once a market it traded in
 * resolved. Its figures still count resolved markets only. Against a real Postgres.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts } from '@/db/schema';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

async function buy(token: string, marketId: string) {
  const res = await api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome: 'yes', sharesMicro: '2000000', maxCostMicro: '1000000000' },
  });
  expect(res.status).toBe(201);
}

async function comment(token: string, marketId: string) {
  const problemId = (await api('GET', `/markets/${marketId}`)).body.problem.id;
  expect((await api('POST', `/problems/${problemId}/comments`, { token, body: { body: 'hi' } })).status).toBe(201);
}

describe('the ranking from the first trade (#257)', () => {
  it('F-257-AC1: a trader with a public profile is listed once it trades in a market still open, with no figures yet', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const quiet = await personWithToken('quiet');
    const open = await makeMarket(alice.account.id, 'open', 'Still open');
    await comment(bob.token, open.marketId);
    // Bob has a public profile but hasn't traded: not yet.
    expect((await api('GET', '/ranking')).body.items).toEqual([]);

    await buy(bob.token, open.marketId);
    // Quiet trades too, without a public profile: never listed.
    await buy(quiet.token, open.marketId);
    const items = (await api('GET', '/ranking')).body.items;
    expect(items.map((i: { handle: string }) => i.handle)).toEqual(['bob']);
    expect(items[0]).toMatchObject({
      rank: 1,
      profitMicro: '0',
      investedMicro: '0',
      volumeMicro: '0',
      roi: null,
      winRate: null,
      proofs: 0,
    });
  });

  it('F-257-AC2: an institution’s board counts a trader whose markets are all still open', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const open = await makeMarket(alice.account.id, 'open', 'Still open');
    await db
      .update(accounts)
      .set({ institution: 'Example University', showInstitution: true })
      .where(eq(accounts.id, bob.account.id));
    await comment(bob.token, open.marketId);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([]);

    await buy(bob.token, open.marketId);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([
      { name: 'Example University', traders: 1 },
    ]);
    const board = (await api('GET', '/ranking?institution=Example%20University')).body.items;
    expect(board.map((i: { handle: string }) => i.handle)).toEqual(['bob']);
  });
});
