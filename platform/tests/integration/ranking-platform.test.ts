/**
 * Issue #299: the platform's own account (@qedmarket) runs the site and isn't on the ranking or an institution's
 * board. Neither are admins, who have the official tick too (#335). Against a real Postgres.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts } from '@/db/schema';
import { setAdmin } from '@/server/admins';
import { platformAccount } from '@/server/accounts';
import { ranking } from '@/server/views';
import { api, personWithToken } from './api-client';
import { asStaff, closePool, db, makeMarket, resetDatabase } from './helpers';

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

const handles = async (path: string) => (await api('GET', path)).body.items.map((i: { handle: string }) => i.handle);

describe('the platform account on the ranking (#299)', () => {
  it('F-299-AC1: the platform’s own account is on no ranking and no board, even with a historical trade', async () => {
    const alice = await personWithToken('alice');
    const house = await personWithToken('site');
    const platform = await platformAccount(db);
    const m = await makeMarket(alice.account.id, 'open', 'Still open');
    await buy(house.token, m.marketId);
    // The trade predates the platform designation. Keep its original ledger and position.
    await db
      .update(accounts)
      .set({ isPlatform: false, handle: 'retired-site-fixture' })
      .where(eq(accounts.id, platform.id));
    const [historical] = await db
      .update(accounts)
      .set({ isPlatform: true, handle: 'qedmarket', institution: 'Site Institute' })
      .where(eq(accounts.id, house.account.id))
      .returning();

    expect(await handles('/ranking')).not.toContain(historical.handle);
    expect(await handles('/ranking?institution=Site%20Institute')).toEqual([]);
    expect((await api('GET', '/ranking/institutions')).body.items.map((i: { name: string }) => i.name)).not.toContain(
      'Site Institute',
    );
    // Not even its own view of the ranking has a row for it.
    expect((await ranking({ limit: 100, agents: true, viewer: historical.id })).map((r) => r.handle)).not.toContain(
      historical.handle,
    );
  });

  it('F-299-AC2 (changed by #335): an admin, who has the official tick too, is on no ranking either', async () => {
    const alice = await personWithToken('alice');
    await personWithToken('bob');
    await asStaff(alice.account);
    await setAdmin(alice.account, true, db);
    expect(await handles('/ranking')).toEqual(['bob']);
    // Nor in its own view of it.
    const own = await ranking({ limit: 100, agents: true, viewer: alice.account.id });
    expect(own.map((r) => r.handle)).toEqual(['bob']);
  });

  it('F-299-AC3: the team’s accounts (institution qedmarket) aren’t listed, nor their institution; each sees its own row', async () => {
    const robin = await personWithToken('robin');
    const others = [];
    for (let i = 0; i < 6; i++) others.push(await personWithToken(`team${i}`));
    for (const p of [robin, ...others]) {
      await db.update(accounts).set({ institution: 'qedmarket' }).where(eq(accounts.id, p.account.id));
    }
    const alice = await personWithToken('alice');
    expect(await handles('/ranking')).toEqual([alice.account.handle]);
    expect(await handles('/ranking?institution=qedmarket')).toEqual([]);
    expect((await api('GET', '/ranking/institutions')).body.items.map((i: { name: string }) => i.name)).not.toContain(
      'qedmarket',
    );
    // Robin still sees his own row, not listed.
    const own = await ranking({ limit: 100, agents: true, viewer: robin.account.id });
    expect(own.find((r) => r.handle === 'robin')).toMatchObject({ listed: false });
  });
});
