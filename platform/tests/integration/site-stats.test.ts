/**
 * Issue #372: the site's numbers in a period, for `GET /api/v1/stats` and the banner. Against a real Postgres.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, comments, markets, orders, submissions } from '@/db/schema';
import { setAdmin } from '@/server/admins';
import { createAccount, platformAccount } from '@/server/accounts';
import { postComment } from '@/server/comments';
import { resolve } from '@/server/engine';
import { resetLiveVisitorsCache } from '@/server/live-visitors';
import { computeSiteStats, resetSiteStatsCache, SITE_STATS_TTL_MS, siteStats } from '@/server/site-stats';
import { STATS_PERIODS } from '@/lib/site-stats';
import { api, personWithToken } from './api-client';
import { asStaff, closePool, db, makeMarket, resetDatabase, totalBalance } from './helpers';

beforeEach(async () => {
  resetSiteStatsCache();
  await resetDatabase();
}, 60_000);

afterAll(closePool);

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

type Person = Awaited<ReturnType<typeof personWithToken>>;

async function buy(who: Person, marketId: string, shares = '2000000') {
  const res = await api('POST', `/markets/${marketId}/orders`, {
    token: who.token,
    body: { outcome: 'yes', sharesMicro: shares, maxCostMicro: '1000000000' },
  });
  expect(res.status).toBe(201);
  return res.body.orderId as string;
}

/**
 * A small site with something in every window:
 *
 * - people: alice (made 40 days ago), bob (3 days ago), six from "Big U" (now), the platform's own account, an
 *   admin and a team member (not counted); one agent made now; every market's maker is the house (not counted);
 * - fills: bob now, a fill the platform account placed before it became official, alice 10 days ago, a Big U person 40 days ago;
 * - markets: m1 open, m2 solved by a proof now, m3 opened 40 days ago and resolved NO then;
 * - proofs: a passed one 2 days ago (the solution), a rejected one now, a passed one 40 days ago;
 * - comments: two now, one removed, one 40 days ago.
 */
async function aSite() {
  const alice = await personWithToken('alice');
  const bob = await personWithToken('bob');
  const bigU: Person[] = [];
  for (let i = 0; i < 6; i++) {
    const p = await personWithToken(`uni${i}`);
    await db.update(accounts).set({ institution: 'Big U' }).where(eq(accounts.id, p.account.id));
    bigU.push(p);
  }
  const site = await personWithToken('site');
  const staff = await personWithToken('staff');
  await db.update(accounts).set({ institution: 'qedmarket' }).where(eq(accounts.id, staff.account.id));
  const boss = await personWithToken('boss');
  await asStaff(boss.account);
  await setAdmin(boss.account, true, db);
  await createAccount({ handle: 'robot', displayName: 'robot', isBot: true }, db);

  await db
    .update(accounts)
    .set({ createdAt: ago(40) })
    .where(eq(accounts.id, alice.account.id));
  await db
    .update(accounts)
    .set({ createdAt: ago(3) })
    .where(eq(accounts.id, bob.account.id));

  const m1 = await makeMarket(alice.account.id, 'm-open', 'Still open');
  const m2 = await makeMarket(bob.account.id, 'm-solved', 'Solved');
  const m3 = await makeMarket(alice.account.id, 'm-old', 'Old');
  await db
    .update(markets)
    .set({ createdAt: ago(40) })
    .where(eq(markets.id, m3.marketId));

  await buy(bob, m1.marketId);
  await buy(site, m1.marketId);
  const currentPlatform = await platformAccount(db);
  await db
    .update(accounts)
    .set({ isPlatform: false, handle: 'retired-site-fixture', isHouse: true })
    .where(eq(accounts.id, currentPlatform.id));
  await db.update(accounts).set({ isPlatform: true, handle: 'qedmarket' }).where(eq(accounts.id, site.account.id));
  const aliceFill = await buy(alice, m2.marketId, '1000000');
  const uniFill = await buy(bigU[0], m2.marketId, '3000000');
  await db
    .update(orders)
    .set({ createdAt: ago(10) })
    .where(eq(orders.id, aliceFill));
  await db
    .update(orders)
    .set({ createdAt: ago(40) })
    .where(eq(orders.id, uniFill));

  const proof = (commit: string) => ({
    challengeId: m2.challenge.id,
    verifierId: m2.verifier.id,
    accountId: bob.account.id,
    repoUrl: 'https://github.com/bob/proof',
    commit,
    sha256: commit.padEnd(64, '0'),
    params: {},
  });
  const [solution] = await db
    .insert(submissions)
    .values({ ...proof('a1'), status: 'passed', createdAt: ago(2), decidedAt: ago(2) })
    .returning();
  await db.insert(submissions).values({ ...proof('b2'), status: 'rejected', decidedAt: new Date() });
  await db.insert(submissions).values({ ...proof('c3'), status: 'passed', createdAt: ago(40), decidedAt: ago(40) });

  expect(await resolve(m2.marketId, 'yes', solution.id, db)).toBe(true);
  expect(await resolve(m3.marketId, 'no', null, db)).toBe(true);
  await db
    .update(markets)
    .set({ resolvedAt: ago(40) })
    .where(eq(markets.id, m3.marketId));

  const problem = m1.problemId;
  await postComment({ problemId: problem, accountId: bob.account.id, body: 'First', via: 'web' }, db);
  await postComment({ problemId: problem, accountId: alice.account.id, body: 'Second', via: 'web' }, db);
  const gone = await postComment({ problemId: problem, accountId: alice.account.id, body: 'Spam', via: 'web' }, db);
  const old = await postComment({ problemId: problem, accountId: bob.account.id, body: 'Old', via: 'web' }, db);
  await db.update(comments).set({ removedAt: new Date(), removedReason: 'spam' }).where(eq(comments.id, gone.id));
  await db
    .update(comments)
    .set({ createdAt: ago(40) })
    .where(eq(comments.id, old.id));
  return { alice, bob, bigU, site, boss };
}

/** What the fills in the database add up to, from their rows (not from the markets' caches). */
async function fills(since: Date | null) {
  const rows = await db.select().from(orders);
  const inside = rows.filter((o) => since === null || o.createdAt >= since);
  return {
    volume: inside.reduce((a, o) => a + (o.costMicro < 0n ? -o.costMicro : o.costMicro), 0n),
    trades: inside.length,
  };
}

describe('the site’s numbers (#372)', () => {
  it('F-372-AC1: counts accounts apart as people and agents, and leaves out the house, the platform and admins', async () => {
    await aSite();
    const all = await computeSiteStats('all', db);
    // alice, bob, six from Big U; the agent. Not the platform's account, the admin, the team's own or three market makers.
    expect(all.accounts).toEqual({ total: 9, people: 8, agents: 1, new: 9, newPeople: 8, newAgents: 1 });
    // Alice, made 40 days ago, is out of the month; bob, made 3 days ago, is out of the day.
    const month = await computeSiteStats('30d', db);
    expect(month.accounts).toMatchObject({ total: 9, new: 8, newPeople: 7, newAgents: 1 });
    const week = await computeSiteStats('7d', db);
    expect(week.accounts).toMatchObject({ new: 8, newPeople: 7, newAgents: 1 });
    const day = await computeSiteStats('24h', db);
    expect(day.accounts).toMatchObject({ total: 9, new: 7, newPeople: 6, newAgents: 1 });
  });

  it('F-372-AC2: the institutions are the ones the ranking shows', async () => {
    const { alice, bob, bigU } = await aSite();
    const shown = async () => (await computeSiteStats('7d', db)).institutions;
    // Every institution an account shows is on the ranking (#370), however few: Big U, and Example University,
    // which the addresses of alice and bob (@example.org) give them.
    expect(await shown()).toEqual({ shown: 2 });
    // One that only hidden accounts are from is not: alice moves to another institution and hides it, bob hides his.
    await db
      .update(accounts)
      .set({ institution: 'Small College', showInstitution: false })
      .where(eq(accounts.id, alice.account.id));
    expect(await shown()).toEqual({ shown: 2 });
    await db.update(accounts).set({ showInstitution: false }).where(eq(accounts.id, bob.account.id));
    expect(await shown()).toEqual({ shown: 1 });
    // The team's own is never counted.
    await db.update(accounts).set({ institution: 'qedmarket' }).where(eq(accounts.id, bigU[1].account.id));
    expect(await shown()).toEqual({ shown: 1 });
    // One account showing its institution is enough for it to count.
    await db.update(accounts).set({ showInstitution: true }).where(eq(accounts.id, alice.account.id));
    expect(await shown()).toEqual({ shown: 2 });
  });

  it('F-372-AC3: volume, trades and active traders in each period, from the fills', async () => {
    await aSite();
    for (const [period, days, traders] of [
      ['24h', 1, 1],
      ['7d', 7, 1],
      ['30d', 30, 2],
      ['all', null, 3],
    ] as const) {
      const stats = await computeSiteStats(period, db);
      const expected = await fills(days === null ? null : ago(days));
      expect(stats.trading.volumeMicro).toBe(expected.volume);
      expect(stats.trading.trades).toBe(expected.trades);
      // The platform's own fill counts as a trade, but the platform is not a trader.
      expect(stats.trading.activeTraders).toBe(traders);
    }
    const all = await computeSiteStats('all', db);
    expect(all.trading.volumeMicro).toBeGreaterThan(0n);
    expect(all.trading.trades).toBe(4);
    // For every period the all-time figures are the same, and they are what the markets add up to.
    const caches = await db.select().from(markets);
    for (const period of STATS_PERIODS) {
      const s = await computeSiteStats(period, db);
      expect(s.trading.allTimeVolumeMicro).toBe(caches.reduce((a, m) => a + m.volumeMicro, 0n));
      expect(s.trading.allTimeTrades).toBe(caches.reduce((a, m) => a + m.orderCount, 0));
      expect(s.trading.allTimeVolumeMicro).toBe(all.trading.volumeMicro);
    }
  });

  it('F-372-AC4: markets open now, opened and resolved in the period, and problems solved by a proof', async () => {
    await aSite();
    const all = await computeSiteStats('all', db);
    expect(all.markets).toEqual({ open: 1, opened: 3, resolved: 2, problemsSolved: 1 });
    // m3 was opened and resolved 40 days ago; resolving it NO solved nothing.
    const week = await computeSiteStats('7d', db);
    expect(week.markets).toEqual({ open: 1, opened: 2, resolved: 1, problemsSolved: 1 });
    const day = await computeSiteStats('24h', db);
    expect(day.markets).toEqual({ open: 1, opened: 2, resolved: 1, problemsSolved: 1 });
  });

  it('F-372-AC5: proofs submitted and accepted in the period and all time, and comments written, those removed left out', async () => {
    await aSite();
    const day = await computeSiteStats('24h', db);
    expect(day.proofs).toEqual({ submitted: 1, accepted: 0, allTimeSubmitted: 3, allTimeAccepted: 2 });
    const week = await computeSiteStats('7d', db);
    expect(week.proofs).toMatchObject({ submitted: 2, accepted: 1 });
    const all = await computeSiteStats('all', db);
    expect(all.proofs).toEqual({ submitted: 3, accepted: 2, allTimeSubmitted: 3, allTimeAccepted: 2 });
    expect(day.comments.count).toBe(2);
    expect((await computeSiteStats('30d', db)).comments.count).toBe(2);
    expect(all.comments.count).toBe(3);
  });

  it('F-372-AC6: an empty site is all zeros, not an error', async () => {
    for (const period of STATS_PERIODS) {
      const s = await computeSiteStats(period, db);
      expect(s.accounts.total).toBe(0);
      expect(s.trading.volumeMicro).toBe(0n);
      expect(s.trading.activeTraders).toBe(0);
      expect(s.institutions.shown).toBe(0);
      expect(s.proofs.allTimeAccepted).toBe(0);
    }
  });

  it('F-372-AC7: reading the numbers moves no money', async () => {
    await aSite();
    const before = await totalBalance();
    for (const period of STATS_PERIODS) await computeSiteStats(period, db);
    expect(await totalBalance()).toBe(before);
  });

  it('F-372-AC8: an answer is kept for a minute, then counted again', async () => {
    await personWithToken('first');
    const t0 = 1_800_000_000_000;
    const a = await siteStats('all', t0);
    expect(a.accounts.total).toBe(1);
    await personWithToken('second');
    // Within the minute: the same answer, though the site has grown.
    expect((await siteStats('all', t0 + SITE_STATS_TTL_MS - 1)).accounts.total).toBe(1);
    expect(await siteStats('all', t0 + 1)).toBe(a);
    // Another period is counted on its own.
    expect((await siteStats('24h', t0 + 1)).accounts.total).toBe(2);
    // After it: counted again.
    expect((await siteStats('all', t0 + SITE_STATS_TTL_MS)).accounts.total).toBe(2);
  });
});

describe('AI agents that trade (#372)', () => {
  it('F-372-AC12: agents active in each period are the agents among the active traders, not the platform’s own', async () => {
    const { bob, bigU, site } = await aSite();
    // Fills: bob now, a fill the platform account placed before it became official, alice 10 days ago, a Big U person 40 days ago. None of them is an agent yet.
    for (const period of STATS_PERIODS) expect((await computeSiteStats(period, db)).trading.activeAgents).toBe(0);

    // Bob (a fill now) and the platform account (a fill now, but never counted) become agents; so does a Big U
    // person whose only fill is 40 days old.
    for (const who of [bob, site, bigU[0]]) {
      await db.update(accounts).set({ isBot: true }).where(eq(accounts.id, who.account.id));
    }
    for (const [period, agents, traders] of [
      ['24h', 1, 1],
      ['7d', 1, 1],
      ['30d', 1, 2],
      ['all', 2, 3],
    ] as const) {
      const stats = await computeSiteStats(period, db);
      expect(stats.trading.activeAgents).toBe(agents);
      expect(stats.trading.activeTraders).toBe(traders);
      expect(stats.trading.activeAgents).toBeLessThanOrEqual(stats.trading.activeTraders);
    }
    // An agent that has not traded is an account, not an active trader: 'robot' stays out of every period.
    expect((await computeSiteStats('all', db)).accounts.agents).toBe(3);
  });

  it('F-372-AC12: an empty site has no active agents', async () => {
    for (const period of STATS_PERIODS) expect((await computeSiteStats(period, db)).trading.activeAgents).toBe(0);
  });
});

describe('GET /stats (#372)', () => {
  it('F-372-AC9: anyone may read it, with the amounts as strings and a minute’s cache', async () => {
    await aSite();
    const res = await api('GET', '/stats?period=7d');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    expect(res.body.period).toBe('7d');
    expect(typeof res.body.since).toBe('string');
    expect(typeof res.body.trading.volumeMicro).toBe('string');
    expect(typeof res.body.trading.allTimeVolumeMicro).toBe('string');
    expect(res.body.accounts.total).toBe(9);
    expect(res.body.institutions.shown).toBe(2);
    // A token that is wrong changes nothing: no credential is read.
    expect((await api('GET', '/stats?period=7d', { token: 'not-a-token' })).status).toBe(200);
  });

  it('F-372-AC13: people on the site now is null, not an error, when Umami is not configured; the counts are all there', async () => {
    const keys = ['UMAMI_URL', 'UMAMI_WEBSITE_ID', 'UMAMI_API_TOKEN'] as const;
    const saved = keys.map((k) => process.env[k]);
    for (const k of keys) delete process.env[k];
    resetLiveVisitorsCache();
    try {
      await aSite();
      const res = await api('GET', '/stats?period=7d');
      expect(res.status).toBe(200);
      expect(res.body.liveVisitors).toBeNull();
      expect(res.body.trading.activeAgents).toBe(0);
      expect(res.body.accounts.total).toBe(9);
      // Only the address and the website, no token: still null, and still no error.
      process.env.UMAMI_URL = 'http://127.0.0.1:9';
      process.env.UMAMI_WEBSITE_ID = 'site';
      resetLiveVisitorsCache();
      expect((await api('GET', '/stats?period=all')).body.liveVisitors).toBeNull();
    } finally {
      keys.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
      resetLiveVisitorsCache();
    }
  });

  it('F-372-AC10: the period defaults to a week, `all` has no start, and an unknown period is refused', async () => {
    await personWithToken('solo');
    expect((await api('GET', '/stats')).body.period).toBe('7d');
    const all = await api('GET', '/stats?period=all');
    expect(all.status).toBe(200);
    expect(all.body.since).toBeNull();
    for (const bad of ['1y', '', 'ALL', '7d,30d']) {
      const res = await api('GET', `/stats?period=${encodeURIComponent(bad)}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    }
    expect((await api('POST', '/stats')).status).toBe(405);
  });

  it('F-372-AC11: the answer is site-wide: no handle, no email, no account id, no institution name', async () => {
    const { alice, bob } = await aSite();
    resetSiteStatsCache();
    const text = JSON.stringify((await api('GET', '/stats?period=all')).body);
    for (const secret of [
      'alice',
      'bob',
      'uni0',
      'robot',
      'example.org',
      alice.account.id,
      bob.account.id,
      'Big U',
      'Example University',
    ]) {
      expect(text).not.toContain(secret);
    }
    // The people on the site now is a bare number or null, never a name: it is in the answer, and it says nothing else.
    expect(JSON.parse(text)).toHaveProperty('liveVisitors');
  });
});
