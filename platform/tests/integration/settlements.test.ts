import { eq, sql } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { accounts, ledgerEntries, markets } from '@/db/schema';
import { resolve, trade as engineTrade } from '@/server/engine';
import { voidIt } from '@/server/market-admin';
import { api, personWithToken } from './api-client';
import { balanceOf, closePool, db, makeChallenge, makeVerifier, resetDatabase } from './helpers';

/**
 * Issue #121: when a market resolves, the engine zeroes its positions, so they
 * leave `/me/positions`. What it paid (one unit per winning share, and the
 * market maker's rest back to the creator) is in `GET /me/settlements` and in
 * the portfolio's "Settlements" table, to the micro-unit as in the ledger.
 */

// The portfolio page reads its viewer from the request; here it is whoever `viewer` names.
let viewer: { account: typeof accounts.$inferSelect; isAdmin: boolean } | null = null;
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/server/auth', async (actual) => ({
  ...(await actual<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => viewer,
}));
vi.mock('next/navigation', async (actual) => ({
  ...(await actual<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh() {}, push() {} }),
}));

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const IN_30_DAYS = () => new Date(Date.now() + 30 * 86_400_000).toISOString();

async function trade(token: string, marketId: string, outcome: 'yes' | 'no', sharesMicro: string) {
  const quote = await api('POST', `/markets/${marketId}/quote`, { body: { outcome, sharesMicro } });
  const fill = await api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome, sharesMicro, maxCostMicro: quote.body.costMicro },
  });
  expect(fill.status).toBe(201);
  return BigInt(fill.body.costMicro);
}

async function openMarket(token: string, slug: string) {
  const challenge = await makeChallenge(slug);
  const created = await api('POST', '/markets', {
    token,
    body: { challenge: challenge.slug, verifier: 'lean', dueAt: IN_30_DAYS() },
  });
  expect(created.status).toBe(201);
  const [row] = await db.select().from(markets).where(eq(markets.id, created.body.id));
  return row;
}

const settlementsOf = async (token: string, query = '') =>
  (await api('GET', `/me/settlements${query}`, { token })).body;

describe('settlements (issue #121)', () => {
  it('I121: a YES resolution pays each winning share, nothing for a losing one, and returns the rest to the creator', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    await makeVerifier('lean');
    const market = await openMarket(alice.token, 'resolves-yes');

    const bobCost = await trade(bob.token, market.id, 'yes', '15000000');
    // Carol buys 10 YES and sells 4: 6 are left, with the average cost of the 10.
    const carolBuy = await trade(carol.token, market.id, 'yes', '10000000');
    await trade(carol.token, market.id, 'yes', '-4000000');
    // The creator trades in her own market too, and loses.
    const aliceCost = await trade(alice.token, market.id, 'no', '5000000');

    const makerBefore = await balanceOf(market.makerAccountId);
    const before = { alice: await balanceOf(alice.account.id), bob: await balanceOf(bob.account.id) };
    expect(await resolve(market.id, 'yes', null, db)).toBe(true);
    // Gone from the positions, as before #121.
    expect((await api('GET', '/me/positions', { token: bob.token })).body.items).toEqual([]);

    const bobs = await settlementsOf(bob.token);
    expect(bobs.nextCursor).toBeNull();
    expect(bobs.items).toHaveLength(1);
    expect(bobs.items[0]).toMatchObject({
      marketId: market.id,
      resolvedOutcome: 'yes',
      positions: [
        {
          outcome: 'yes',
          sharesMicro: '15000000',
          costBasisMicro: bobCost.toString(),
          result: 'won',
          payoutMicro: '15000000',
        },
      ],
      collateral: null,
      paidMicro: '15000000',
    });
    expect(bobs.items[0].problemTitle).toBeTruthy();
    expect((await balanceOf(bob.account.id)) - before.bob).toBe(15_000_000n);

    const [carols] = (await settlementsOf(carol.token)).items;
    expect(carols.positions).toEqual([
      {
        outcome: 'yes',
        sharesMicro: '6000000',
        costBasisMicro: (carolBuy - (carolBuy * 4n) / 10n).toString(),
        result: 'won',
        payoutMicro: '6000000',
      },
    ]);
    expect(carols.paidMicro).toBe('6000000');

    // The maker paid 15 + 6 and gave the rest back to alice.
    const returned = makerBefore - 21_000_000n;
    const [alices] = (await settlementsOf(alice.token)).items;
    expect(alices).toMatchObject({
      positions: [
        {
          outcome: 'no',
          sharesMicro: '5000000',
          costBasisMicro: aliceCost.toString(),
          result: 'lost',
          payoutMicro: '0',
        },
      ],
      collateral: { collateralMicro: market.collateralMicro.toString(), returnedMicro: returned.toString() },
      paidMicro: returned.toString(),
    });
    expect((await balanceOf(alice.account.id)) - before.alice).toBe(returned);
    expect(await balanceOf(market.makerAccountId)).toBe(0n);

    // Exactly what the ledger has.
    for (const p of [alice, bob, carol]) {
      const entries = await db.select().from(ledgerEntries).where(eq(ledgerEntries.accountId, p.account.id));
      const settled = entries.filter((e) => e.reason === 'settlement').reduce((s, e) => s + e.deltaMicro, 0n);
      expect((await settlementsOf(p.token)).items[0].paidMicro).toBe(settled.toString());
    }
  });

  it('I121: a NO resolution pays a NO holder, nothing on YES, and lists markets the latest first, paged', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await makeVerifier('lean');
    const first = await openMarket(alice.token, 'first');
    const second = await openMarket(alice.token, 'second');
    await trade(bob.token, first.id, 'yes', '3000000');
    await trade(bob.token, second.id, 'no', '7000000');
    await resolve(first.id, 'no', null, db);
    await resolve(second.id, 'no', null, db);

    const page1 = await settlementsOf(bob.token, '?limit=1');
    expect(page1.items.map((s: { marketId: string }) => s.marketId)).toEqual([second.id]);
    expect(page1.items[0].positions[0]).toMatchObject({ outcome: 'no', result: 'won', payoutMicro: '7000000' });
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await settlementsOf(bob.token, `?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`);
    expect(page2.items.map((s: { marketId: string }) => s.marketId)).toEqual([first.id]);
    expect(page2.items[0]).toMatchObject({
      positions: [{ outcome: 'yes', sharesMicro: '3000000', result: 'lost', payoutMicro: '0' }],
      paidMicro: '0',
    });
    expect(page2.nextCursor).toBeNull();

    // Someone who neither held shares nor created a market has none; nobody's open market is listed.
    const carol = await personWithToken('carol');
    expect((await settlementsOf(carol.token)).items).toEqual([]);
    await openMarket(carol.token, 'still-open');
    expect((await settlementsOf(carol.token)).items).toEqual([]);
    expect((await api('GET', '/me/settlements')).status).toBe(401);
  });

  it('I121: the portfolio shows each payout and the collateral returned, in money', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await makeVerifier('lean');
    const market = await openMarket(alice.token, 'on-the-page');
    await trade(bob.token, market.id, 'yes', '15000000');
    const makerBefore = await balanceOf(market.makerAccountId);
    await resolve(market.id, 'yes', null, db);
    const returned = makerBefore - 15_000_000n;

    const { default: PortfolioPage } = await import('@/app/portfolio/page');
    const { money } = await import('@/lib/format');
    const render = async (accountId: string) => {
      const [account] = await db.select().from(accounts).where(eq(accounts.id, accountId));
      viewer = { account, isAdmin: false };
      return renderToStaticMarkup(await PortfolioPage({ searchParams: Promise.resolve({}) }));
    };
    const rowsOf = (html: string, kind: string) =>
      [...html.matchAll(new RegExp(`<tr[^>]*data-settlement="${kind}"[^>]*>(.*?)</tr>`, 'gs'))].map((m) => m[1]);

    const bobs = await render(bob.account.id);
    expect(bobs).toContain('Settlements');
    const [payout] = rowsOf(bobs, 'payout');
    expect(payout).toContain('YES');
    expect(payout).toContain('won');
    expect(payout).toContain(money(15_000_000n));
    expect(rowsOf(bobs, 'collateral')).toEqual([]);

    const alices = await render(alice.account.id);
    expect(rowsOf(alices, 'payout')).toEqual([]);
    const [collateral] = rowsOf(alices, 'collateral');
    expect(collateral).toContain('Collateral returned');
    expect(collateral).toContain(money(returned));
    expect(collateral).toContain(money(market.collateralMicro));
  });

  it('#16 review-132: a voided market is listed with what it refunded or took back, the `refund` rows, and on the portfolio', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    await makeVerifier('lean');
    const market = await openMarket(alice.token, 'voided-one');
    const [yes] = await db
      .execute<{ id: string }>(sql`select id from outcomes where market_id = ${market.id} and label = 'yes'`)
      .then((r) => r.rows);
    // Carol buys cheap and sells high: a gain the void takes back. Bob keeps his: a refund.
    const bought = await trade(carol.token, market.id, 'yes', '50000000');
    await trade(bob.token, market.id, 'yes', '100000000');
    const sold = await engineTrade(carol.account.id, market.id, yes.id, -50_000_000n, 0n, null, db);
    const gain = -sold.costMicro - bought;
    expect(gain).toBeGreaterThan(0n);
    await voidIt(market.id, admin.account.id, 'broken', db);

    const carols = await settlementsOf(carol.token);
    expect(carols.items).toHaveLength(1);
    expect(carols.items[0]).toMatchObject({
      status: 'voided',
      resolvedOutcome: null,
      positions: [],
      collateral: null,
      refund: { stakeMicro: (-gain).toString(), refundMicro: (-gain).toString() },
      paidMicro: (-gain).toString(),
    });
    const bobs = await settlementsOf(bob.token);
    expect(BigInt(bobs.items[0].refund.refundMicro)).toBeGreaterThan(0n);
    expect(bobs.items[0].refund.refundMicro).toBe(bobs.items[0].refund.stakeMicro);
    const alices = await settlementsOf(alice.token);
    expect(alices.items[0].refund).toEqual({
      stakeMicro: market.collateralMicro.toString(),
      refundMicro: market.collateralMicro.toString(),
    });
    // As the ledger has it.
    const rows = await db.select().from(ledgerEntries).where(eq(ledgerEntries.accountId, carol.account.id));
    expect(rows.filter((r) => r.reason === 'refund').reduce((s, r) => s + r.deltaMicro, 0n)).toBe(-gain);

    const { default: PortfolioPage } = await import('@/app/portfolio/page');
    const [account] = await db.select().from(accounts).where(eq(accounts.id, carol.account.id));
    viewer = { account, isAdmin: false };
    const html = renderToStaticMarkup(await PortfolioPage({ searchParams: Promise.resolve({}) }));
    const [row] = [...html.matchAll(/<tr[^>]*data-settlement="refund"[^>]*>(.*?)<\/tr>/gs)].map((m) => m[1]);
    expect(row).toContain('Gain taken back');
    expect(row).toContain('voided');
  });
});
