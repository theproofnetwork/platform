import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { eq, inArray, sql } from 'drizzle-orm';
import { accounts, challengeLinks, challenges, commentLinks, comments, markets } from '@/db/schema';
import { getPool } from '@/db';
import { rebuildActivity, withActivity } from '@/server/activity';
import { challengeStatement, fillStatements } from '@/server/challenge-source';
import { createChallenge } from '@/server/challenges';
import { postComment } from '@/server/comments';
import { recordExistingLinks } from '@/server/links';
import { countMarkets } from '@/server/views';
import { fakeSnapshotter, setSnapshotter } from '@/server/snapshots';
import { api, personWithToken } from './api-client';
import { closePool, db, makeVerifier, resetDatabase } from './helpers';

/**
 * Search and links, issue #18 (`docs/ai-notes/search.md`): each `I18-ACn` is
 * an acceptance criterion there.
 */

const ORIGIN = 'http://test.local';
const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

beforeEach(async () => {
  await resetDatabase();
  await makeVerifier('lean');
}, 60_000);

afterEach(() => {
  setSnapshotter(fakeSnapshotter());
});

afterAll(async () => {
  await closePool();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- API bodies are checked field by field
type Body = any;

let made = 0;

/** A market opened through the API, on a new challenge (or `challenge`, an existing one's slug). */
async function open(
  token: string,
  o: {
    title?: string;
    description?: string;
    module?: string;
    theorem?: string;
    challenge?: string;
    dueInDays?: number;
  },
): Promise<Body> {
  made += 1;
  const body = o.challenge
    ? { challenge: o.challenge, verifier: 'lean', dueAt: inDays(o.dueInDays ?? 30) }
    : {
        newChallenge: {
          title: o.title ?? `Challenge ${made}`,
          description: o.description,
          locator: {
            git: { repoUrl: 'https://github.com/example/challenges', commit: made.toString(16).padStart(40, '0') },
            module: o.module ?? `Challenges.C${made}`,
            theorem: o.theorem ?? `Challenges.C${made}.main`,
          },
        },
        verifier: 'lean',
        dueAt: inDays(o.dueInDays ?? 30),
      };
  const res = await api('POST', '/markets', { token, body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

async function comment(token: string, marketId: string, body: string): Promise<Body> {
  const res = await api('POST', `/markets/${marketId}/comments`, { token, body: { body } });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

async function get(path: string, token?: string): Promise<Body> {
  const res = await api('GET', path, { token });
  expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body;
}

const slugsOf = (page: { items: { slug: string }[] }) => page.items.map((m) => m.slug);

/** One small trade, through the API. */
async function buy(token: string, marketId: string, outcome: 'yes' | 'no' = 'yes') {
  const fill = await api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome, sharesMicro: '1000000', maxCostMicro: '10000000' },
  });
  expect(fill.status, JSON.stringify(fill.body)).toBe(201);
}

/** GitHub answering 404: tests never fetch anything. */
const notFound = (async () => new Response('', { status: 404 })) as unknown as typeof fetch;
const titlesOf = (page: { items: { challenge: { title: string } }[] }) => page.items.map((m) => m.challenge.title);

const TWIN = [
  'import Mathlib',
  '',
  'namespace Challenges.Twin',
  '',
  '/-- The primes `p` with `p + 2` prime form an unbounded set. -/',
  'theorem main : {p : ℕ | p.Prime ∧ (p + 2).Prime}.Infinite := sorry',
  '',
  'end Challenges.Twin',
].join('\n');

describe('statements in search', () => {
  it('I18-AC1: a word only in the Lean statement finds the challenge', async () => {
    const alice = await personWithToken('alice');
    setSnapshotter(fakeSnapshotter({ 'Challenges/Twin.lean': TWIN }));
    await open(alice.token, { title: 'Twin primes', module: 'Challenges.Twin', theorem: 'Challenges.Twin.main' });
    await open(alice.token, { title: 'Goldbach', description: 'Every even number above two is a sum of two primes.' });

    // In the doc comment, and in the declaration itself (`Set.Infinite`); the theorem is named `main`.
    expect(titlesOf(await get('/markets?q=unbounded'))).toEqual(['Twin primes']);
    expect(titlesOf(await get('/markets?q=infinite'))).toEqual(['Twin primes']);
    expect(titlesOf(await get('/markets?q=unbounded%20-twin'))).toEqual([]);
  });

  it('I18-AC1: a statement fetched later, or kept from before statements existed, is searchable too', async () => {
    const alice = await personWithToken('alice');
    // No file kept by the snapshot: the market page fetches it from GitHub later.
    const market = await open(alice.token, {
      title: 'Fetched',
      module: 'Challenges.Twin',
      theorem: 'Challenges.Twin.main',
    });
    const row = async () => (await db.select().from(challenges).where(eq(challenges.id, market.challenge.id)))[0];
    expect(titlesOf(await get('/markets?q=unbounded'))).toEqual([]);
    const github = (async () => new Response(TWIN)) as unknown as typeof fetch;
    await challengeStatement(await row(), { db, fetch: github });
    expect(titlesOf(await get('/markets?q=unbounded'))).toEqual(['Fetched']);

    // The file kept from before migration 0005, which added statements: the next view fills it, with no fetch.
    await db.update(challenges).set({ statement: null }).where(eq(challenges.id, market.challenge.id));
    expect(titlesOf(await get('/markets?q=unbounded'))).toEqual([]);
    await challengeStatement(await row(), { db, fetch: notFound });
    expect(titlesOf(await get('/markets?q=unbounded'))).toEqual(['Fetched']);
  });

  it('I18-AC2: a market’s challenge carries its statement, or null when the file does not declare it', async () => {
    const alice = await personWithToken('alice');
    setSnapshotter(fakeSnapshotter({ 'Challenges/Twin.lean': TWIN }));
    const found = await open(alice.token, { module: 'Challenges.Twin', theorem: 'Challenges.Twin.main' });
    const missing = await open(alice.token, { module: 'Challenges.Twin', theorem: 'Challenges.Twin.other' });

    expect((await get(`/markets/${found.slug}`)).challenge.statement).toBe(
      [
        '/-- The primes `p` with `p + 2` prime form an unbounded set. -/',
        'theorem main : {p : ℕ | p.Prime ∧ (p + 2).Prime}.Infinite := sorry',
      ].join('\n'),
    );
    expect((await get(`/markets/${missing.slug}`)).challenge.statement).toBeNull();
  });
});

describe('ranking', () => {
  it('I18-AC3: with words and no sort, a title match ranks above a match only in the description', async () => {
    const alice = await personWithToken('alice');
    await open(alice.token, { title: 'Goldbach conjecture', description: 'Even numbers as sums of two primes.' });
    // Newer, so first when sorted by date.
    await open(alice.token, {
      title: 'Ternary problem',
      description: 'Weaker than goldbach: odd numbers, three primes.',
    });

    expect(titlesOf(await get('/markets?q=goldbach'))).toEqual(['Goldbach conjecture', 'Ternary problem']);
    // Half-typed: the last word ranks as a prefix, as it matches.
    expect(titlesOf(await get('/markets?q=goldba'))).toEqual(['Goldbach conjecture', 'Ternary problem']);
    expect(titlesOf(await get('/markets?q=goldbach&sort=new'))).toEqual(['Ternary problem', 'Goldbach conjecture']);
    // Without words there is nothing to rank by: newest first, as before.
    expect(titlesOf(await get('/markets?sort=relevance'))).toEqual(['Ternary problem', 'Goldbach conjecture']);
  });

  /** 20 trades (or comments) a month ago, as the engine would have recorded them then. */
  async function pastActivity(marketId: string, column: 'tradingActivity' | 'discussionActivity', n: number) {
    for (let i = 0; i < n; i++) {
      const at = new Date(Date.now() - 30 * DAY + i * 60_000);
      await db
        .update(markets)
        .set({ [column]: withActivity(markets[column], at) })
        .where(eq(markets.id, marketId));
    }
  }

  it('I18-AC4: 10 trades or comments today outrank 20 a month ago, with no background job', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const busyLastMonth = await open(alice.token, { title: 'Busy last month' });
    const busyToday = await open(alice.token, { title: 'Busy today' });
    await open(alice.token, { title: 'Quiet' });

    await pastActivity(busyLastMonth.id, 'tradingActivity', 20);
    await pastActivity(busyLastMonth.id, 'discussionActivity', 20);
    for (let i = 0; i < 10; i++) {
      const fill = await api('POST', `/markets/${busyToday.id}/orders`, {
        token: bob.token,
        body: { outcome: i % 2 ? 'no' : 'yes', sharesMicro: '1000000', maxCostMicro: '10000000' },
      });
      expect(fill.status).toBe(201);
      await comment(bob.token, busyToday.id, `Comment ${i}`);
    }

    expect(titlesOf(await get('/markets?sort=trending'))).toEqual(['Busy today', 'Busy last month', 'Quiet']);
    expect(titlesOf(await get('/markets?sort=discussion'))).toEqual(['Busy today', 'Busy last month', 'Quiet']);
  });

  it('keeps the numbers trade by trade exactly as a rebuild from the stored trades and comments would', async () => {
    const alice = await personWithToken('alice');
    const market = await open(alice.token, { title: 'Traded' });
    for (let i = 0; i < 5; i++) {
      await api('POST', `/markets/${market.id}/orders`, {
        token: alice.token,
        body: { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '10000000' },
      });
      await comment(alice.token, market.id, `Comment ${i}`);
    }
    const read = async () => (await db.select().from(markets).where(eq(markets.id, market.id)))[0];
    const kept = await read();
    await rebuildActivity(db);
    const rebuilt = await read();
    expect(kept.tradingActivity).not.toBeNull();
    // The rebuild reads the database's microseconds, the engine its millisecond `Date`.
    expect(Math.abs(kept.tradingActivity! - rebuilt.tradingActivity!)).toBeLessThan(1e-6);
    expect(Math.abs(kept.discussionActivity! - rebuilt.discussionActivity!)).toBeLessThan(1e-6);
    expect(Math.abs(kept.volumeActivity! - rebuilt.volumeActivity!)).toBeLessThan(1e-6);
    // The comment's own time, from the database's clock, exactly.
    expect(kept.lastCommentAt).toEqual(rebuilt.lastCommentAt);
  });

  it('rebuilds a batch of markets at a time, to the same numbers as all at once', async () => {
    const alice = await personWithToken('alice');
    const traded = [];
    for (const title of ['One', 'Two', 'Three']) {
      const market = await open(alice.token, { title });
      await buy(alice.token, market.id);
      await comment(alice.token, market.id, `On ${title}.`);
      traded.push(market.id);
    }
    await open(alice.token, { title: 'Quiet' });
    const numbers = async () =>
      (await db.select().from(markets).orderBy(markets.id)).map((m) => [
        m.tradingActivity,
        m.discussionActivity,
        m.volumeActivity,
        m.lastCommentAt?.getTime() ?? null,
      ]);
    await rebuildActivity(db);
    const whole = await numbers();
    // From nothing, one market per batch: four batches, each its own transaction.
    await db
      .update(markets)
      .set({ tradingActivity: null, discussionActivity: null, volumeActivity: null, lastCommentAt: null });
    await rebuildActivity(db, 1);
    expect(await numbers()).toEqual(whole);
    expect(whole.filter(([trading]) => trading !== null)).toHaveLength(traded.length);
  });

  it('I18-AC12: ending puts the closest to being decided first, active the latest trade or comment', async () => {
    const alice = await personWithToken('alice');
    const in20 = await open(alice.token, { title: 'In 20 days', dueInDays: 20 });
    const in5 = await open(alice.token, { title: 'In 5 days', dueInDays: 5 });
    await open(alice.token, { title: 'In 10 days', dueInDays: 10 });
    const closed = await open(alice.token, { title: 'Closed' });
    const resolved = await open(alice.token, { title: 'Resolved', dueInDays: 1 });
    // Past its due date and being verified, and resolved: set directly, as only the order is under test.
    await db
      .update(markets)
      .set({ dueAt: new Date(Date.now() - DAY) })
      .where(eq(markets.id, closed.id));
    await db.update(markets).set({ status: 'resolved' }).where(eq(markets.id, resolved.id));

    expect(titlesOf(await get('/markets?sort=ending&status=all'))).toEqual([
      'Closed',
      'In 5 days',
      'In 10 days',
      'In 20 days',
      'Resolved',
    ]);
    expect(titlesOf(await get('/markets?sort=ending&status=open'))).toEqual(['In 5 days', 'In 10 days', 'In 20 days']);

    await buy(alice.token, in20.id);
    await comment(alice.token, in5.id, 'The latest thing that happened.');
    // Then the ones where nothing happened, newest first.
    expect(titlesOf(await get('/markets?sort=active&status=all'))).toEqual([
      'In 5 days',
      'In 20 days',
      'Resolved',
      'Closed',
      'In 10 days',
    ]);
  });

  it('I18-AC12: recent volume counts credits traded lately, total volume all of them, a question all its due dates', async () => {
    const alice = await personWithToken('alice');
    const lastMonth = await open(alice.token, { title: 'Big last month' });
    const today = await open(alice.token, { title: 'Smaller today' });
    // 1,000 credits traded 30 days ago, recorded as the engine would have then.
    const thousand = 1_000_000_000n;
    await db
      .update(markets)
      .set({
        volumeMicro: thousand,
        volumeActivity: withActivity(markets.volumeActivity, new Date(Date.now() - 30 * DAY), Number(thousand)),
      })
      .where(eq(markets.id, lastMonth.id));
    // More today than what is left of 1,000 after four half-lives and a bit, about 51.
    const fill = await api('POST', `/markets/${today.id}/orders`, {
      token: alice.token,
      body: { outcome: 'yes', sharesMicro: '150000000', maxCostMicro: '300000000' },
    });
    expect(fill.status, JSON.stringify(fill.body)).toBe(201);
    expect(BigInt(fill.body.costMicro)).toBeGreaterThan(60_000_000n);

    expect(titlesOf(await get('/markets?sort=recent_volume'))).toEqual(['Smaller today', 'Big last month']);
    expect(titlesOf(await get('/markets?sort=volume'))).toEqual(['Big last month', 'Smaller today']);

    // Grouped, a question's volume is all of its due dates': 2 × 600 beats 1,000.
    const split = await open(alice.token, { title: 'Split' });
    const splitLater = await open(alice.token, { challenge: split.challenge.slug, dueInDays: 90 });
    await db
      .update(markets)
      .set({ volumeMicro: 600_000_000n })
      .where(inArray(markets.id, [split.id, splitLater.id]));
    expect(titlesOf(await get('/markets?sort=volume&grouped=true'))).toEqual([
      'Split',
      'Big last month',
      'Smaller today',
    ]);
    expect(titlesOf(await get('/markets?sort=volume'))[0]).toBe('Big last month');
  });

  it('lists one row per question when searching, counts questions, and pages grouped lists without repeats', async () => {
    const alice = await personWithToken('alice');
    const twin = await open(alice.token, { title: 'Twin primes' });
    await open(alice.token, { challenge: twin.challenge.slug, dueInDays: 90 });
    await open(alice.token, { title: 'Twin towers of numbers' });
    await open(alice.token, { title: 'Goldbach' });

    // The search reads the challenge, so the list joins it; one row per question either way.
    expect(titlesOf(await get('/markets?q=twin&grouped=true')).sort()).toEqual([
      'Twin primes',
      'Twin towers of numbers',
    ]);
    expect(await countMarkets({ q: 'twin', grouped: true })).toBe(2);
    expect(await countMarkets({ q: 'twin' })).toBe(3);
    expect(await countMarkets({ grouped: true })).toBe(3);

    for (const sort of ['new', 'trending', 'relevance']) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Body = await get(
          `/markets?q=twin&grouped=true&sort=${sort}&limit=1${cursor ? `&cursor=${cursor}` : ''}`,
        );
        seen.push(...titlesOf(page));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen.sort(), sort).toEqual(['Twin primes', 'Twin towers of numbers']);
    }
  });

  it('shows a question with nothing open by the due date being verified, not a resolved one', async () => {
    const alice = await personWithToken('alice');
    const verifying = await open(alice.token, { title: 'Pending proof', dueInDays: 60 });
    const resolved = await open(alice.token, { challenge: verifying.challenge.slug, dueInDays: 30 });
    await open(alice.token, { title: 'Open question' });
    // The earlier due date resolved NO; the later one is past due, its proof still being verified.
    // Both are past: by due date alone, the resolved one would come first.
    await db
      .update(markets)
      .set({ status: 'resolved', dueAt: new Date(Date.now() - 10 * DAY) })
      .where(eq(markets.id, resolved.id));
    await db
      .update(markets)
      .set({ dueAt: new Date(Date.now() - DAY) })
      .where(eq(markets.id, verifying.id));

    const grouped = await get('/markets?grouped=true&sort=ending&status=all');
    expect(slugsOf(grouped)[0]).toBe(verifying.slug);
    expect(grouped.items[0].status).toBe('closed');
    expect(titlesOf(grouped)).toEqual(['Pending proof', 'Open question']);
  });

  it('counted past activity in migration 0005 exactly as rebuildActivity does', async () => {
    const alice = await personWithToken('alice');
    const market = await open(alice.token, { title: 'Traded' });
    for (let i = 0; i < 3; i++) {
      await buy(alice.token, market.id);
      await comment(alice.token, market.id, `Comment ${i}`);
    }
    const read = async () => (await db.select().from(markets).where(eq(markets.id, market.id)))[0];
    await rebuildActivity(db);
    const rebuilt = await read();

    const migration = readFileSync(join(process.cwd(), 'drizzle/0005_search_links.sql'), 'utf8');
    const backfills = migration.split('--> statement-breakpoint').filter((st) => st.includes('UPDATE "markets" m SET'));
    expect(backfills).toHaveLength(4);
    await db
      .update(markets)
      .set({ tradingActivity: null, discussionActivity: null, volumeActivity: null, lastCommentAt: null });
    for (const backfill of backfills) await db.execute(sql.raw(backfill));
    const migrated = await read();
    expect(Math.abs(migrated.tradingActivity! - rebuilt.tradingActivity!)).toBeLessThan(1e-9);
    expect(Math.abs(migrated.discussionActivity! - rebuilt.discussionActivity!)).toBeLessThan(1e-9);
    expect(Math.abs(migrated.volumeActivity! - rebuilt.volumeActivity!)).toBeLessThan(1e-9);
    expect(migrated.lastCommentAt).toEqual(rebuilt.lastCommentAt);
  });

  it('orders by recent activity for any history, and events decades apart neither overflow nor underflow', async () => {
    const alice = await personWithToken('alice');
    const a = await open(alice.token, { title: 'A' });
    const b = await open(alice.token, { title: 'B' });
    const now = Date.now();
    const decayed = (hoursAgo: number[]) => hoursAgo.reduce((sum, h) => sum + 2 ** (-h / (7 * 24)), 0);
    const record = async (marketId: string, hoursAgo: number[]) => {
      await db.update(markets).set({ tradingActivity: null }).where(eq(markets.id, marketId));
      for (const h of hoursAgo) {
        await db
          .update(markets)
          .set({ tradingActivity: withActivity(markets.tradingActivity, new Date(now - h * 3_600_000)) })
          .where(eq(markets.id, marketId));
      }
    };
    const hours = fc.array(fc.integer({ min: 0, max: 200 * 24 }), { minLength: 1, maxLength: 6 });
    await fc.assert(
      fc.asyncProperty(hours, hours, async (ha, hb) => {
        const [da, db_] = [decayed(ha), decayed(hb)];
        fc.pre(Math.abs(da - db_) > 1e-9 * Math.max(da, db_));
        await record(a.id, ha);
        await record(b.id, hb);
        expect(titlesOf(await get('/markets?sort=trending'))).toEqual(da > db_ ? ['A', 'B'] : ['B', 'A']);
      }),
      { numRuns: 15 },
    );

    for (const [first, second] of [
      [new Date(0), new Date(now)],
      [new Date(now), new Date(0)],
    ]) {
      await record(a.id, []);
      for (const at of [first, second]) {
        await db
          .update(markets)
          .set({ tradingActivity: withActivity(markets.tradingActivity, at) })
          .where(eq(markets.id, a.id));
      }
      const [row] = await db.select().from(markets).where(eq(markets.id, a.id));
      expect(Number.isFinite(row.tradingActivity)).toBe(true);
    }
  });

  it('pages a ranked sort by offset without repeats, and ranks a grouped question by its most active due date', async () => {
    const alice = await personWithToken('alice');
    const first = await open(alice.token, { title: 'Grouped' });
    const later = await open(alice.token, { challenge: first.challenge.slug, dueInDays: 90 });
    await open(alice.token, { title: 'Other' });
    await open(alice.token, { title: 'Third' });
    await pastActivity(later.id, 'tradingActivity', 3);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Body = await get(`/markets?sort=trending&limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...slugsOf(page));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(4);
    expect(new Set(seen).size).toBe(4);
    expect(seen[0]).toBe(later.slug);

    // Grouped, the question shows its next due date but ranks by the busier later one.
    const grouped = await get('/markets?sort=trending&grouped=true');
    expect(slugsOf(grouped)[0]).toBe(first.slug);
  });
});

describe('links', () => {
  /**
   * T, L1 and L2, and R, whose description reduces T to L1 and L2. Two more
   * markets appear in it only in forms that don't count: in code, and as a
   * relative link (which comments don't show as a link), or on another site.
   */
  async function decomposition(token: string) {
    const t = await open(token, { title: 'T' });
    const l1 = await open(token, { title: 'L1' });
    const l2 = await open(token, { title: 'L2' });
    const inCode = await open(token, { title: 'In code' });
    const relative = await open(token, { title: 'Relative' });
    const r = await open(token, {
      title: 'R',
      description: [
        `[T](${ORIGIN}/markets/${t.slug}) follows from **${ORIGIN}/markets/${l1.slug}**`,
        `and [L2](${ORIGIN}/markets/${l2.id}/trades), named by its id.`,
        `Not links: \`${ORIGIN}/markets/${inCode.slug}\`, the relative [path](/markets/${relative.slug}),`,
        `https://example.com/markets/${inCode.slug} and [no market](${ORIGIN}/markets/nothing-here).`,
      ].join(' '),
    });
    return { t, l1, l2, r, inCode, relative };
  }

  it('I18-AC5: records platform links to markets in a description or a comment, and nothing else', async () => {
    const alice = await personWithToken('alice');
    const { t, l1, l2, r, inCode, relative } = await decomposition(alice.token);
    const recorded = await db.select().from(challengeLinks);
    const marketOf = new Map([t, l1, l2, inCode, relative].map((m: Body) => [m.id, m.challenge.title]));
    expect(recorded.every((l) => l.challengeId === r.challenge.id)).toBe(true);
    expect(recorded.map((l) => marketOf.get(l.marketId)).sort()).toEqual(['L1', 'L2', 'T']);

    const tLater = await open(alice.token, { challenge: t.challenge.slug, dueInDays: 90 });
    const elsewhere = await open(alice.token, { title: 'Elsewhere' });
    const remark = await comment(alice.token, elsewhere.id, 'A remark worth pointing at.');
    const posted = await comment(
      alice.token,
      t.id,
      [
        `See [L1](${ORIGIN}/markets/${l1.slug}#comments) and [L1 again](${ORIGIN}/markets/${l1.slug}/trades).`,
        `A comment's page links its market: ${remark.url}`,
        `Our own question's other due date doesn't count: ${ORIGIN}/markets/${tLater.slug}.`,
        '```',
        `${ORIGIN}/markets/${l2.slug}`,
        '```',
        `Nor another site's: https://example.org/markets/${l2.slug}`,
      ].join('\n'),
    );
    const fromComment = await db.select().from(commentLinks).where(eq(commentLinks.commentId, posted.id));
    expect(fromComment.map((l) => l.marketId).sort()).toEqual([l1.id, elsewhere.id].sort());
  });

  it('I18-AC6: linkedFrom lists what a challenge builds on, linksTo what builds on it', async () => {
    const alice = await personWithToken('alice');
    const { l1, r } = await decomposition(alice.token);
    const l1Later = await open(alice.token, { challenge: l1.challenge.slug, dueInDays: 90 });

    expect(titlesOf(await get(`/markets?linkedFrom=${r.slug}`)).sort()).toEqual(['L1', 'L1', 'L2', 'T']);
    expect(titlesOf(await get(`/markets?linkedFrom=${r.slug}&grouped=true`)).sort()).toEqual(['L1', 'L2', 'T']);
    expect(titlesOf(await get(`/markets?linksTo=${l1.slug}`))).toEqual(['R']);
    // Links are per challenge: another due date of L1 is built on just the same.
    expect(titlesOf(await get(`/markets?linksTo=${l1Later.id}`))).toEqual(['R']);
    expect(titlesOf(await get(`/markets?linksTo=${r.slug}`))).toEqual([]);
    expect((await api('GET', '/markets?linksTo=no-such-market')).status).toBe(404);
  });

  it('I18-AC7: the comment feed lists comments linking a market, and an author’s comments, newest first', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const { t, l1 } = await decomposition(alice.token);
    const first = await comment(bob.token, l1.id, `This is the hard half of [T](${ORIGIN}/markets/${t.slug}).`);
    const second = await comment(alice.token, l1.id, `Agreed, ${ORIGIN}/markets/${t.slug} needs it.`);
    await comment(bob.token, t.id, 'No links here.');

    const linking = await get(`/comments?linksTo=${t.slug}`);
    expect(linking.items.map((c: Body) => c.id)).toEqual([second.id, first.id]);
    expect(linking.items[0].market).toMatchObject({ id: l1.id, slug: l1.slug, title: 'L1' });

    const bobs = await get('/comments?author=bob');
    expect(bobs.items.map((c: Body) => c.body)).toEqual(['No links here.', first.body]);

    const pageOne = await get('/comments?limit=2');
    const pageTwo = await get(`/comments?limit=2&cursor=${pageOne.nextCursor}`);
    expect([...pageOne.items, ...pageTwo.items].map((c: Body) => c.body)).toEqual([
      'No links here.',
      second.body,
      first.body,
    ]);
    expect(pageTwo.nextCursor).toBeNull();
    expect((await api('GET', '/comments?author=nobody')).status).toBe(404);

    // On T's own challenge, another due date linking T is no link between statements.
    const tLater = await open(alice.token, { challenge: t.challenge.slug, dueInDays: 90 });
    await comment(bob.token, tLater.id, `The other due date: ${ORIGIN}/markets/${t.slug}`);
    expect((await get(`/comments?linksTo=${t.slug}`)).items.map((c: Body) => c.id)).toEqual([second.id, first.id]);
  });
});

describe('comment sorts', () => {
  it('I18-AC13: a discussion sorts newest, oldest or by most replies, and pages through each without repeats', async () => {
    const alice = await personWithToken('alice');
    const market = await open(alice.token, { title: 'Discussed' });
    const reply = async (parentId: string, body: string) => {
      const res = await api('POST', `/markets/${market.id}/comments`, { token: alice.token, body: { body, parentId } });
      expect(res.status).toBe(201);
    };
    const a = await comment(alice.token, market.id, 'A');
    await comment(alice.token, market.id, 'B');
    const c = await comment(alice.token, market.id, 'C');
    await reply(a.id, 'A1');
    await reply(a.id, 'A2');
    await reply(c.id, 'C1');

    const order = async (sort: string) => {
      const bodies: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Body = await get(
          `/markets/${market.id}/comments?limit=2&sort=${sort}${cursor ? `&cursor=${cursor}` : ''}`,
        );
        bodies.push(...page.comments.map((x: Body) => x.body));
        cursor = page.nextCursor;
      } while (cursor);
      return bodies;
    };
    expect(await order('new')).toEqual(['C', 'B', 'A']);
    expect(await order('old')).toEqual(['A', 'B', 'C']);
    expect(await order('replies')).toEqual(['A', 'C', 'B']);
    expect((await api('GET', `/markets/${market.id}/comments?sort=best`)).status).toBe(400);
    // A cursor belongs to its order: a newest-first one means nothing to "most replies", and back.
    const byDate = await get(`/markets/${market.id}/comments?limit=1&sort=new`);
    const byReplies = await get(`/markets/${market.id}/comments?limit=1&sort=replies`);
    expect((await api('GET', `/markets/${market.id}/comments?sort=replies&cursor=${byDate.nextCursor}`)).status).toBe(
      400,
    );
    expect((await api('GET', `/markets/${market.id}/comments?sort=new&cursor=${byReplies.nextCursor}`)).status).toBe(
      400,
    );
  });
});

describe('trade permalinks', () => {
  it('I18-AC14: a trade has a page and an API view with its market, never its account, and links its market', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const market = await open(alice.token, { title: 'Traded' });
    const fill = await api('POST', `/markets/${market.id}/orders`, {
      token: bob.token,
      body: { outcome: 'no', sharesMicro: '2000000', maxCostMicro: '10000000' },
    });
    expect(fill.status).toBe(201);
    const url = `${ORIGIN}/trades/${fill.body.orderId}`;
    expect(fill.body.url).toBe(url);
    expect((await get(`/markets/${market.id}/orders`)).items[0].url).toBe(url);
    expect((await get('/me/orders', bob.token)).items[0].url).toBe(url);

    const trade = await get(`/trades/${fill.body.orderId}`);
    expect(Object.keys(trade).sort()).toEqual([
      'costMicro',
      'createdAt',
      'id',
      'market',
      'outcome',
      'priceAfter',
      'priceBefore',
      'sharesMicro',
      'url',
    ]);
    expect(trade).toMatchObject({
      url,
      outcome: 'no',
      sharesMicro: '2000000',
      market: { id: market.id, slug: market.slug, title: 'Traded', url: `${ORIGIN}/markets/${market.slug}` },
    });
    expect((await api('GET', '/trades/00000000-0000-4000-8000-000000000000')).status).toBe(404);

    // Linked from a comment on another market, the trade links its market.
    const elsewhere = await open(alice.token, { title: 'Elsewhere' });
    const linking = await comment(alice.token, elsewhere.id, `Look at this sell: ${url}`);
    const recorded = await db.select().from(commentLinks).where(eq(commentLinks.commentId, linking.id));
    expect(recorded.map((l) => l.marketId)).toEqual([market.id]);
    expect((await get(`/comments?linksTo=${market.slug}`)).items.map((x: Body) => x.market.title)).toEqual([
      'Elsewhere',
    ]);
  });
});

describe('the backfill after migration 0005 (npm run search:backfill)', () => {
  it('fills statements, records links in older texts and counts activity again, and can run again', async () => {
    const alice = await personWithToken('alice');
    setSnapshotter(fakeSnapshotter({ 'Challenges/Twin.lean': TWIN }));
    const kept = await open(alice.token, { title: 'Kept', module: 'Challenges.Twin', theorem: 'Challenges.Twin.main' });
    setSnapshotter(fakeSnapshotter());
    const target = await open(alice.token, { title: 'Target' });
    const older = await open(alice.token, { title: 'Older' });
    await buy(alice.token, target.id);
    // As before the migration: no statement, links never recorded, no activity counted.
    await db.update(challenges).set({ statement: null }).where(eq(challenges.id, kept.challenge.id));
    await db
      .update(challenges)
      .set({ description: `Uses ${ORIGIN}/markets/${target.slug}.` })
      .where(eq(challenges.id, older.challenge.id));
    await db
      .insert(comments)
      .values({ marketId: kept.id, accountId: alice.account.id, body: `See ${ORIGIN}/markets/${target.slug}` });
    await db.update(markets).set({ tradingActivity: null, discussionActivity: null });

    expect(await fillStatements({ db, fetch: notFound })).toBe(1);
    expect(await recordExistingLinks(db)).toBe(2);
    await rebuildActivity(db);

    expect(titlesOf(await get('/markets?q=unbounded'))).toEqual(['Kept']);
    expect(titlesOf(await get(`/markets?linksTo=${target.slug}`))).toEqual(['Older']);
    expect((await get(`/comments?linksTo=${target.slug}`)).items.map((c: Body) => c.market.title)).toEqual(['Kept']);
    // Counted again: Target's trade, and Kept's comment; Older has neither.
    expect(titlesOf(await get('/markets?sort=recent_volume'))[0]).toBe('Target');
    expect(titlesOf(await get('/markets?sort=trending')).at(-1)).toBe('Older');

    expect(await recordExistingLinks(db)).toBe(2);
    expect(await db.select().from(challengeLinks)).toHaveLength(1);
    expect(await db.select().from(commentLinks)).toHaveLength(1);
  });
});

describe('lock order', () => {
  /** Waits until some transaction of the test database waits for a row lock. */
  async function someoneWaitsForALock() {
    for (let i = 0; i < 200; i++) {
      const { rows } = await getPool().query(
        `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if (rows[0].n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('nothing waited for a lock');
  }

  /**
   * Holds `marketId`'s row as a trade does (`engine.ts`: market rows before
   * account rows), lets `write` start and block on it, then takes the trader's
   * account. Writing a text that links the market must not take the account
   * first: Postgres would abort one of the two with a deadlock (40P01).
   */
  async function asATradeHoldsTheMarket(marketId: string, traderId: string, write: () => Promise<unknown>) {
    const trade = await getPool().connect();
    try {
      await trade.query('begin');
      await trade.query('select 1 from markets where id = $1 for update', [marketId]);
      const written = write().then(
        () => 'written',
        (err: unknown) => err,
      );
      await someoneWaitsForALock();
      await trade.query('select 1 from accounts where id = $1 for update', [traderId]);
      await trade.query('commit');
      expect(await written).toBe('written');
    } finally {
      await trade.query('rollback').catch(() => {});
      trade.release();
    }
  }

  it('a comment linking a market waits for a trade on it instead of deadlocking', async () => {
    const alice = await personWithToken('alice');
    const here = await open(alice.token, { title: 'Here' });
    const there = await open(alice.token, { title: 'There' });
    await asATradeHoldsTheMarket(there.id, alice.account.id, () =>
      postComment({ marketId: here.id, accountId: alice.account.id, body: `See ${ORIGIN}/markets/${there.slug}` }, db),
    );
    expect(await db.select().from(commentLinks)).toHaveLength(1);
  });

  it('a challenge whose description links a market waits for a trade on it instead of deadlocking', async () => {
    const alice = await personWithToken('alice');
    const there = await open(alice.token, { title: 'There' });
    await asATradeHoldsTheMarket(there.id, alice.account.id, () =>
      createChallenge(
        {
          title: 'Builds on there',
          description: `Uses ${ORIGIN}/markets/${there.slug}.`,
          locator: {
            git: { repoUrl: 'https://github.com/example/challenges', commit: 'f'.repeat(40) },
            module: 'Challenges.Builds',
            theorem: 'Challenges.Builds.main',
          },
          createdBy: alice.account.id,
        },
        db,
      ),
    );
    expect(await db.select().from(challengeLinks)).toHaveLength(1);
  });
});

describe('permalinks and profiles', () => {
  it('I18-AC8: one comment with its market, and a public profile with nothing private', async () => {
    const alice = await personWithToken('alice');
    const market = await open(alice.token, { title: 'Discussed' });
    const posted = await comment(alice.token, market.id, 'A remark.');

    const one = await get(`/comments/${posted.id}`);
    expect(one).toMatchObject({
      id: posted.id,
      body: 'A remark.',
      parentId: null,
      market: { id: market.id, slug: market.slug, title: 'Discussed' },
      author: { handle: 'alice' },
    });
    expect((await api('GET', '/comments/00000000-0000-4000-8000-000000000000')).status).toBe(404);

    const profile = await get('/users/alice');
    expect(Object.keys(profile).sort()).toEqual(['createdAt', 'displayName', 'handle', 'isBot', 'url']);
    expect(profile).toMatchObject({ handle: 'alice', displayName: 'alice', isBot: false });
    const [maker] = await db
      .select({ handle: accounts.handle })
      .from(accounts)
      .where(eq(accounts.isHouse, true))
      .limit(1);
    expect((await api('GET', `/users/${encodeURIComponent(maker.handle)}`)).status).toBe(404);
    expect((await api('GET', '/users/nobody')).status).toBe(404);
  });

  it('I18-AC9: every market, comment and user carries an absolute url on the site', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const market = await open(alice.token, { title: 'Linked up' });
    const posted = await comment(alice.token, market.id, 'Hello @bob');

    const marketUrl = `${ORIGIN}/markets/${market.slug}`;
    const commentUrl = `${ORIGIN}/comments/${posted.id}`;
    expect(market.url).toBe(marketUrl);
    expect((await get('/markets')).items[0].url).toBe(marketUrl);
    expect(posted).toMatchObject({ url: commentUrl, author: { url: `${ORIGIN}/users/alice` } });
    expect((await get(`/markets/${market.id}/comments`)).comments[0].url).toBe(commentUrl);
    const entry = (await get('/comments')).items[0];
    expect(entry).toMatchObject({
      url: commentUrl,
      market: { url: marketUrl },
      author: { url: `${ORIGIN}/users/alice` },
    });
    expect(await get(`/comments/${posted.id}`)).toMatchObject({ url: commentUrl });
    expect((await get('/me/mentions', bob.token)).items[0]).toMatchObject({
      url: commentUrl,
      market: { url: marketUrl },
      author: { url: `${ORIGIN}/users/alice` },
    });
    expect((await get('/users/bob')).url).toBe(`${ORIGIN}/users/bob`);
  });
});

describe('typed parameters', () => {
  it('I18-AC10: creator lists exactly that account’s markets', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await open(alice.token, { title: 'Alice 1' });
    await open(bob.token, { title: 'Bob 1' });
    await open(alice.token, { title: 'Alice 2' });

    expect(titlesOf(await get('/markets?creator=alice'))).toEqual(['Alice 2', 'Alice 1']);
    expect(titlesOf(await get('/markets?creator=bob'))).toEqual(['Bob 1']);
    expect((await api('GET', '/markets?creator=nobody')).status).toBe(404);
  });

  it('I18-AC11: a filter that cannot be read comes back in ignored, and the rest still applies', async () => {
    const alice = await personWithToken('alice');
    await open(alice.token, { title: 'Twin primes' });
    await open(alice.token, { title: 'Goldbach' });

    const page = await get(`/markets?q=${encodeURIComponent('twin yes>=abc')}`);
    expect(titlesOf(page)).toEqual(['Twin primes']);
    expect(page.ignored).toHaveLength(1);
    expect(page.ignored[0]).toContain('yes>=abc');
    expect((await get('/markets?q=twin')).ignored).toEqual([]);
  });
});
