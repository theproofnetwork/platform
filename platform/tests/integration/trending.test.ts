import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { markets, orders } from '@/db/schema';
import { api, personWithToken } from './api-client';
import { closePool, db, makeVerifier, resetDatabase } from './helpers';

/**
 * Trending markets, issue #76: `GET /markets?sort=trending` and the home page's
 * section (`server/trending.ts`). Accounts that changed their position lately,
 * each once and by its net change, so trading back and forth counts for nothing.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

beforeEach(async () => {
  await resetDatabase();
  await makeVerifier('lean');
}, 60_000);

afterAll(async () => {
  await closePool();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- API bodies are checked field by field
type Body = any;

type Person = Awaited<ReturnType<typeof personWithToken>>;

let made = 0;

/** A market opened through the API, on a new challenge titled `title`. */
async function open(by: Person, title: string): Promise<Body> {
  made += 1;
  const res = await api('POST', '/markets', {
    token: by.token,
    body: {
      newChallenge: {
        title,
        locator: {
          git: { repoUrl: 'https://github.com/example/challenges', commit: made.toString(16).padStart(40, '0') },
          params: { module: `Challenges.C${made}`, theorem: `Challenges.C${made}.main` },
        },
      },
      verifier: 'lean',
      dueAt: inDays(30),
    },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

/** A trade through the API: `shares` whole shares, negative to sell. */
async function trade(by: Person, marketId: string, outcome: 'yes' | 'no', shares: number) {
  const fill = await api('POST', `/markets/${marketId}/orders`, {
    token: by.token,
    body: {
      outcome,
      sharesMicro: String(shares * 1_000_000),
      maxCostMicro: shares > 0 ? String(shares * 1_000_000) : '0',
    },
  });
  expect(fill.status, JSON.stringify(fill.body)).toBe(201);
}

async function get(path: string): Promise<Body> {
  const res = await api('GET', path);
  expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body;
}

const titlesOf = (page: { items: { challenge: { title: string } }[] }) => page.items.map((m) => m.challenge.title);
const trending = async (query = '') => titlesOf(await get(`/markets?sort=trending${query}`));

/** Moves every trade on the market `marketId` back, as if made `hours` ago. */
async function tradedHoursAgo(marketId: string, hours: number) {
  await db
    .update(orders)
    .set({ createdAt: new Date(Date.now() - hours * HOUR) })
    .where(eq(orders.marketId, marketId));
}

async function people(n: number, prefix = 'p'): Promise<Person[]> {
  return Promise.all(Array.from({ length: n }, (_, i) => personWithToken(`${prefix}${i}`)));
}

describe('sort=trending (#76)', () => {
  it('#76: a wash trader, one account buying and selling back, does not make a market trend', async () => {
    const [maker, washer, honest] = await people(3);
    const washed = await open(maker, 'Washed');
    const hedged = await open(maker, 'Hedged');
    const traded = await open(maker, 'Traded once');
    // Twenty trades back and forth, and a YES bought against as much NO: no net change.
    for (let i = 0; i < 10; i++) {
      await trade(washer, washed.id, 'yes', 5);
      await trade(washer, washed.id, 'yes', -5);
    }
    await trade(washer, hedged.id, 'yes', 20);
    await trade(washer, hedged.id, 'no', 20);
    await trade(honest, traded.id, 'yes', 1);

    expect(await trending()).toEqual(['Traded once']);
    // In a grouped list too, and whatever the status filter.
    expect(await trending('&grouped=true&status=open')).toEqual(['Traded once']);
  });

  it('#76: a net change under one share does not count an account', async () => {
    const [maker, a] = await people(2);
    const m = await open(maker, 'Nearly washed');
    await trade(a, m.id, 'yes', 1.5);
    await trade(a, m.id, 'yes', -1);
    expect(await trending()).toEqual([]);
    await trade(a, m.id, 'yes', 0.5);
    expect(await trending()).toEqual(['Nearly washed']);
  });

  it('#76: distinct traders make a market trend, the most accounts first', async () => {
    const traders = await people(4);
    const [maker, whale] = traders;
    const two = await open(maker, 'Two traders');
    const three = await open(maker, 'Three traders');
    const whaled = await open(maker, 'One big trader');
    await open(maker, 'Quiet');
    for (const p of traders.slice(0, 2)) await trade(p, two.id, 'yes', 1);
    for (const p of traders.slice(0, 3)) await trade(p, three.id, 'no', 1);
    // One account, many shares: still one account.
    await trade(whale, whaled.id, 'yes', 200);

    const page = await get('/markets?sort=trending');
    expect(titlesOf(page)).toEqual(['Three traders', 'Two traders', 'One big trader']);
    expect(page.nextCursor).toBeNull();
    // Between as many accounts, the bigger net changes first.
    await trade(traders[3], whaled.id, 'yes', 1);
    expect(await trending()).toEqual(['Three traders', 'One big trader', 'Two traders']);
  });

  it('#76: closed and resolved markets never trend, whatever the status filter', async () => {
    const traders = await people(3);
    const [maker] = traders;
    const stillOpen = await open(maker, 'Open');
    const pastDue = await open(maker, 'Past due');
    const resolved = await open(maker, 'Resolved');
    for (const m of [stillOpen, pastDue, resolved]) for (const p of traders) await trade(p, m.id, 'yes', 1);
    await db
      .update(markets)
      .set({ dueAt: new Date(Date.now() - HOUR) })
      .where(eq(markets.id, pastDue.id));
    await db.update(markets).set({ status: 'resolved', resolvedAt: new Date() }).where(eq(markets.id, resolved.id));

    for (const status of ['', '&status=all', '&status=closed', '&status=resolved', '&status=open&grouped=true']) {
      const expected = status === '&status=closed' || status === '&status=resolved' ? [] : ['Open'];
      expect(await trending(status), status).toEqual(expected);
    }
  });

  it('#76: at most the limit, 10 for the home page, and the rest on the next page', async () => {
    const traders = await people(3);
    for (let i = 0; i < 12; i++) {
      const m = await open(traders[i % 3], `Market ${i}`);
      // Market i has 1 to 3 traders, so the order is fixed by its traders, then newest first.
      for (const p of traders.slice(0, 1 + (i % 3))) await trade(p, m.id, 'yes', 1);
    }
    const page = await get('/markets?sort=trending&limit=10');
    expect(page.items).toHaveLength(10);
    expect(page.nextCursor).not.toBeNull();
    const rest = await get(`/markets?sort=trending&limit=10&cursor=${page.nextCursor}`);
    expect(rest.items).toHaveLength(2);
    expect(rest.nextCursor).toBeNull();
    expect(new Set([...titlesOf(page), ...titlesOf(rest)]).size).toBe(12);
  });

  it('#76: the last 24 hours, or the last 7 days when fewer than 10 open markets moved in them', async () => {
    const traders = await people(2);
    // Opening a market costs collateral: twelve need more than one account's grant.
    const makers = await people(4, 'maker');
    const maker = (i: number) => makers[i % makers.length];
    const busyLastWeek = await open(maker(0), 'Busy three days ago');
    const lastMonth = await open(maker(1), 'Busy eight days ago');
    for (const p of traders) {
      await trade(p, busyLastWeek.id, 'yes', 1);
      await trade(p, lastMonth.id, 'yes', 1);
    }
    await tradedHoursAgo(busyLastWeek.id, 72);
    await tradedHoursAgo(lastMonth.id, 8 * 24);
    const today: Body[] = [];
    for (let i = 0; i < 9; i++) {
      today.push(await open(maker(i), `Today ${i}`));
      await trade(traders[1], today[i].id, 'yes', 1);
    }

    // Nine markets moved today: too few, so the week counts, and two traders three days ago come first.
    let titles = await trending();
    expect(titles[0]).toBe('Busy three days ago');
    expect(titles).toHaveLength(10);
    expect(titles).not.toContain('Busy eight days ago');

    // A tenth today: the day is enough, and three days ago no longer counts.
    const tenth = await open(maker(3), 'Today 9');
    await trade(traders[1], tenth.id, 'yes', 1);
    titles = await trending();
    expect(titles).toHaveLength(10);
    expect(titles).not.toContain('Busy three days ago');
    expect(titles.every((t) => t.startsWith('Today'))).toBe(true);

    // 23 hours ago is still today; 25 is not.
    await tradedHoursAgo(tenth.id, 23);
    expect(await trending()).toContain('Today 9');
    await tradedHoursAgo(tenth.id, 25);
    expect(await trending()).toContain('Busy three days ago');
  });

  it('#76: the OpenAPI document offers sort=trending on GET /markets', async () => {
    const doc = await get('/openapi.json');
    const sort = doc.paths['/markets'].get.parameters.find((p: Body) => p.name === 'sort');
    expect(sort.schema.enum).toContain('trending');
    expect(sort.description ?? sort.schema.description).toMatch(/trending/);
  });
});
