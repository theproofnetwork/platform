import { Manifest } from '@/lib/contract';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  accounts,
  challengeLinks,
  challenges,
  commentLinks,
  comments,
  markets,
  outcomes,
  problemParticipants,
  problems,
  verifiers,
} from '@/db/schema';
import { getPool } from '@/db';
import { challengeStatement, fillStatements } from '@/server/challenge-source';
import { createChallenge } from '@/server/challenges';
import { postComment } from '@/server/comments';
import { recordExistingLinks } from '@/server/links';
import { recordParticipants } from '@/server/participants';
import { countMarkets } from '@/server/views';
import { fakeSnapshotter, setSnapshotter } from '@/server/snapshots';
import { api, personWithToken } from './api-client';
import { closePool, db, makeVerifier, resetDatabase } from './helpers';

/**
 * Search and links, issue #18: each `I18-ACn` is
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
            params: { module: o.module ?? `Challenges.C${made}`, theorem: o.theorem ?? `Challenges.C${made}.main` },
          },
        },
        verifier: 'lean',
        dueAt: inDays(o.dueInDays ?? 30),
      };
  const res = await api('POST', '/markets', { token, body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

/** A comment on the problem of the market `marketId`. */
async function comment(token: string, marketId: string, body: string): Promise<Body> {
  const problemId = (await get(`/markets/${marketId}`)).problem.id;
  const res = await api('POST', `/problems/${problemId}/comments`, { token, body: { body } });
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

/** The verifier the markets are on, for `challengeStatement`. */
const lean = async () => (await db.select().from(verifiers).where(eq(verifiers.slug, 'lean')))[0];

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
  it('indexes a declared snapshot statement and keeps each challenge in its own forecast series', async () => {
    const alice = await personWithToken('alice');
    const verifier = await lean();
    const manifest = Manifest.parse({
      ...verifier.manifest,
      parameters: {
        challenge: {
          fields: {
            task: { type: 'string', label: 'Task title' },
            path: { type: 'string', label: 'Statement file', format: 'repo_path' },
          },
        },
      },
      presentation: {
        challenge: {
          titleFrom: 'task',
          statement: { label: 'Problem statement', source: { kind: 'snapshotFile', pathField: 'path' } },
        },
      },
    });
    await db.update(verifiers).set({ manifest }).where(eq(verifiers.id, verifier.id));
    const text = 'Find a certificate of equinumerosity.';
    setSnapshotter(fakeSnapshotter({ 'tasks/a.txt': text, 'tasks/b.txt': 'Find a bijection.' }));
    const git = { repoUrl: 'https://github.com/example/tasks', commit: '1'.repeat(40) };
    const market = async (task: string, path: string, due: number, problem?: string) =>
      api('POST', '/markets', {
        token: alice.token,
        body: {
          verifier: verifier.id,
          problem,
          dueAt: inDays(due),
          newChallenge: { title: task, locator: { git, params: { task, path } } },
        },
      });
    const first = await market('Certificate A', 'tasks/a.txt', 10);
    expect(first).toMatchObject({
      status: 201,
      body: { challenge: { statement: text, sourceUrl: `${git.repoUrl}/blob/${git.commit}/tasks/a.txt` } },
    });
    expect((await market('Certificate B', 'tasks/b.txt', 20, first.body.problem.id)).status).toBe(201);
    expect(titlesOf(await get('/markets?q=equinumerosity'))).toEqual(['Certificate A']);
    expect(titlesOf(await get('/markets?q=param.path%3Aa.txt'))).toEqual(['Certificate A']);
    const forecast = await get(`/problems/${first.body.problem.id}/forecast`);
    expect(forecast.expectedAt).toBeNull();
    expect(forecast.series.map((s: { markets: unknown[] }) => s.markets.length)).toEqual([1, 1]);
  });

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

  it('I18-AC1: a statement kept from before statements existed is searchable too; nothing is fetched for one not kept', async () => {
    const alice = await personWithToken('alice');
    // No file kept by the snapshot: nothing is fetched from GitHub to make up for it (#148).
    const market = await open(alice.token, {
      title: 'Kept later',
      module: 'Challenges.Twin',
      theorem: 'Challenges.Twin.main',
    });
    const row = async () => (await db.select().from(challenges).where(eq(challenges.id, market.challenge.id)))[0];
    expect(await challengeStatement(await row(), await lean(), { db })).toBeNull();
    expect(titlesOf(await get('/markets?q=unbounded'))).toEqual([]);

    // The file kept from before migration 0013, which added statements: the next view fills it.
    await db.update(challenges).set({ source: TWIN, statement: null }).where(eq(challenges.id, market.challenge.id));
    expect(titlesOf(await get('/markets?q=unbounded'))).toEqual([]);
    await challengeStatement(await row(), await lean(), { db });
    expect(titlesOf(await get('/markets?q=unbounded'))).toEqual(['Kept later']);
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

  it('reads a file that does not declare the theorem once, not on every view', async () => {
    const alice = await personWithToken('alice');
    setSnapshotter(fakeSnapshotter({ 'Challenges/Twin.lean': TWIN }));
    const missing = await open(alice.token, { module: 'Challenges.Twin', theorem: 'Challenges.Twin.other' });
    const row = async () => (await db.select().from(challenges).where(eq(challenges.id, missing.challenge.id)))[0];
    // Read when it was created: nothing to show, and no need to read it again.
    expect((await row()).statement).toBe('');
    // Kept from before statements existed: the next view reads it, once.
    await db.update(challenges).set({ statement: null }).where(eq(challenges.id, missing.challenge.id));
    await challengeStatement(await row(), await lean(), { db });
    expect((await row()).statement).toBe('');
    expect(await fillStatements({ db })).toBe(0);
    expect((await get(`/markets/${missing.slug}`)).challenge.statement).toBeNull();
    expect(titlesOf(await get('/markets?q=unbounded'))).toEqual([]);
  });

  it('I18-AC15: a list carries no statements, a summary neither descriptions nor statements', async () => {
    const alice = await personWithToken('alice');
    setSnapshotter(fakeSnapshotter({ 'Challenges/Twin.lean': TWIN }));
    const m = await open(alice.token, {
      description: 'Twin primes, described at length.',
      module: 'Challenges.Twin',
      theorem: 'Challenges.Twin.main',
    });
    const keys = (market: Body) => Object.keys(market.challenge);

    const one = await get(`/markets/${m.id}`);
    expect(one.challenge.description).toBe('Twin primes, described at length.');
    expect(one.challenge.statement).toContain('theorem main');
    const [listed] = (await get(`/markets?challenge=${m.challenge.id}`)).items;
    expect(listed.challenge.description).toBe('Twin primes, described at length.');
    expect(keys(listed)).not.toContain('statement');

    for (const summary of [
      await get(`/markets/${m.id}?view=summary`),
      ...(await get(`/markets?challenge=${m.challenge.id}&view=summary`)).items,
      ...(await get(`/markets?challenge=${m.challenge.id}&view=summary&grouped=true`)).items,
    ]) {
      expect(keys(summary)).not.toContain('description');
      expect(keys(summary)).not.toContain('statement');
      expect(summary.challenge.title).toBe(m.challenge.title);
    }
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

  /** Moves every participant of the problem of `marketId` back, as if they last took part `days` ago. */
  async function tookPartDaysAgo(marketId: string, days: number) {
    const [market] = await db.select().from(markets).where(eq(markets.id, marketId));
    await db
      .update(problemParticipants)
      .set({ lastActiveAt: new Date(Date.now() - days * DAY) })
      .where(eq(problemParticipants.problemId, market.problemId));
  }

  it('I18-AC4: participants ranks by the accounts that traded or commented on a problem this week, each once', async () => {
    const [alice, bob, carol, dave] = await Promise.all(
      ['alice', 'bob', 'carol', 'dave'].map((h) => personWithToken(h)),
    );
    // Oldest first, so that a tie (newest first) would put them out of the order expected below.
    const traded = await open(alice.token, { title: 'Traded by three' });
    const discussed = await open(alice.token, { title: 'Discussed by two' });
    const washed = await open(alice.token, { title: 'Washed by one' });
    const lastMonth = await open(alice.token, { title: 'Busy last month' });
    await open(alice.token, { title: 'Quiet' });

    for (const p of [alice, carol, dave]) await buy(p.token, traded.id);
    await comment(alice.token, discussed.id, 'One view.');
    await comment(carol.token, discussed.id, 'Another.');
    // One account, 20 trades back and forth and 20 comments: one participant.
    for (let i = 0; i < 20; i++) {
      await buy(bob.token, washed.id, i % 2 ? 'no' : 'yes');
      await comment(bob.token, washed.id, `Again ${i}.`);
    }
    // Four accounts, but a month ago: none this week.
    for (const p of [alice, bob, carol, dave]) await buy(p.token, lastMonth.id);
    await tookPartDaysAgo(lastMonth.id, 30);

    expect(titlesOf(await get('/markets?sort=participants'))).toEqual([
      'Traded by three',
      'Discussed by two',
      'Washed by one',
      'Quiet',
      'Busy last month',
    ]);
    // A week is 7 days: 8 days ago no longer counts, 6 days ago still does.
    await tookPartDaysAgo(traded.id, 8);
    expect(titlesOf(await get('/markets?sort=participants'))[0]).toBe('Discussed by two');
    await tookPartDaysAgo(traded.id, 6);
    expect(titlesOf(await get('/markets?sort=participants'))[0]).toBe('Traded by three');
  });

  it('records who took part trade by trade and comment by comment, as recordParticipants does from them', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const one = await open(alice.token, { title: 'One' });
    const two = await open(alice.token, { title: 'Two' });
    await buy(alice.token, one.id);
    await comment(bob.token, one.id, 'First.');
    await buy(bob.token, two.id);
    await buy(bob.token, two.id, 'no');
    const rows = () =>
      db.select().from(problemParticipants).orderBy(problemParticipants.problemId, problemParticipants.accountId);
    const kept = await rows();
    expect(kept).toHaveLength(3);

    await db.delete(problemParticipants);
    expect(await recordParticipants(db)).toBe(3);
    expect(await rows()).toEqual(kept);
    // Safe to run again, and it never moves a time back.
    await tookPartDaysAgo(one.id, -1);
    const later = await rows();
    await recordParticipants(db);
    expect(await rows()).toEqual(later);
  });

  it('F-28-AC1: uncertain, likely and unlikely go by the YES price, resolved markets last', async () => {
    const alice = await personWithToken('alice');
    const at = async (title: string, yes: number) => {
      const m = await open(alice.token, { title });
      // The price is the market's `headline`, as fills leave it: set directly, as only the order is under test.
      await db.update(markets).set({ headline: yes }).where(eq(markets.id, m.id));
      return m;
    };
    await at('Ten', 0.1);
    await at('Fifty-five', 0.55);
    await at('Ninety', 0.9);
    const settled = await at('Settled YES', 0.5);
    const yesId = (await db.select().from(outcomes).where(eq(outcomes.marketId, settled.id))).find(
      (o) => o.label === 'yes',
    )!.id;
    await db
      .update(markets)
      .set({ status: 'resolved', resolvedOutcomeId: yesId, resolvedAt: new Date() })
      .where(eq(markets.id, settled.id));

    expect(titlesOf(await get('/markets?sort=uncertain&status=all'))).toEqual([
      'Fifty-five',
      'Ninety',
      'Ten',
      'Settled YES',
    ]);
    expect(titlesOf(await get('/markets?sort=likely&status=all'))).toEqual([
      'Ninety',
      'Fifty-five',
      'Ten',
      'Settled YES',
    ]);
    expect(titlesOf(await get('/markets?sort=unlikely&status=all'))).toEqual([
      'Ten',
      'Fifty-five',
      'Ninety',
      'Settled YES',
    ]);
    expect(titlesOf(await get('/markets?sort=likely&status=open'))).toEqual(['Ninety', 'Fifty-five', 'Ten']);
  });

  it('F-28-AC2: resolved puts the latest resolved first', async () => {
    const alice = await personWithToken('alice');
    const settle = async (title: string, daysAgo: number) => {
      const m = await open(alice.token, { title });
      const no = (await db.select().from(outcomes).where(eq(outcomes.marketId, m.id))).find(
        (o) => o.label === 'no',
      )!.id;
      await db
        .update(markets)
        .set({ status: 'resolved', resolvedOutcomeId: no, resolvedAt: new Date(Date.now() - daysAgo * DAY) })
        .where(eq(markets.id, m.id));
    };
    await settle('Week ago', 7);
    await settle('Yesterday', 1);
    await settle('Month ago', 30);
    expect(titlesOf(await get('/markets?sort=resolved&status=resolved'))).toEqual([
      'Yesterday',
      'Week ago',
      'Month ago',
    ]);
  });

  it('F-28-AC3: the new orders are in the API and the home page menu, grouped too', async () => {
    const alice = await personWithToken('alice');
    const first = await open(alice.token, { title: 'Problem A' });
    await open(alice.token, { challenge: first.challenge.slug, dueInDays: 60 });
    await open(alice.token, { title: 'Problem B' });
    for (const sort of ['uncertain', 'likely', 'unlikely', 'resolved']) {
      expect((await api('GET', `/markets?sort=${sort}&status=all`)).status).toBe(200);
      const grouped = await get(`/markets?grouped=true&sort=${sort}&status=all`);
      expect(new Set(grouped.items.map((m: Body) => m.problem.id)).size).toBe(grouped.items.length);
    }
    const view = readFileSync(join(process.cwd(), 'src/app/markets-view.tsx'), 'utf8');
    for (const label of ['Most uncertain', 'Most likely', 'Least likely', 'Recently resolved'])
      expect(view).toContain(label);
  });

  it('F-354-AC1: volume lists the most traded first; grouped, a problem by all its markets together', async () => {
    const alice = await personWithToken('alice');
    const at = async (m: Body, volume: bigint) =>
      db.update(markets).set({ volumeMicro: volume }).where(eq(markets.id, m.id));
    const big = await open(alice.token, { title: 'Big' });
    const small = await open(alice.token, { title: 'Small' });
    const pair = await open(alice.token, { title: 'Pair' });
    const pair2 = await open(alice.token, { challenge: pair.challenge.slug, dueInDays: 60 });
    await at(big, 500_000_000n);
    await at(small, 10_000_000n);
    await at(pair, 300_000_000n);
    await at(pair2, 300_000_000n);
    expect(titlesOf(await get('/markets?sort=volume&status=all'))).toEqual(['Big', 'Pair', 'Pair', 'Small']);
    // Grouped: the pair's two markets together (600) outrank Big (500).
    expect(titlesOf(await get('/markets?sort=volume&status=all&grouped=true'))).toEqual(['Pair', 'Big', 'Small']);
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

  it('lists one row per problem when searching, counts problems, and pages grouped lists without repeats', async () => {
    const alice = await personWithToken('alice');
    const twin = await open(alice.token, { title: 'Twin primes' });
    await open(alice.token, { challenge: twin.challenge.slug, dueInDays: 90 });
    await open(alice.token, { title: 'Twin towers of numbers' });
    await open(alice.token, { title: 'Goldbach' });

    // The search reads the challenge, so the list joins it; one row per problem either way.
    expect(titlesOf(await get('/markets?q=twin&grouped=true')).sort()).toEqual([
      'Twin primes',
      'Twin towers of numbers',
    ]);
    expect(await countMarkets({ q: 'twin', grouped: true })).toBe(2);
    expect(await countMarkets({ q: 'twin' })).toBe(3);
    expect(await countMarkets({ grouped: true })).toBe(3);

    for (const sort of ['new', 'participants', 'relevance']) {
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

  it('shows a problem with nothing open by the due date being verified, not a resolved one', async () => {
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

  it('migration 0013 records who took part so far, and the latest comments, as the app keeps them', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const market = await open(alice.token, { title: 'Traded' });
    await buy(alice.token, market.id);
    await comment(bob.token, market.id, 'Hello.');
    await comment(alice.token, market.id, 'Hello back.');
    const read = async () => ({
      participants: await db.select().from(problemParticipants).orderBy(problemParticipants.accountId),
      lastCommentAt: (await db.select().from(problems).where(eq(problems.id, market.problem.id)))[0].lastCommentAt,
    });
    const kept = await read();
    expect(kept.participants).toHaveLength(2);
    expect(kept.lastCommentAt).not.toBeNull();

    const migration = readFileSync(join(process.cwd(), 'drizzle/0013_search_links.sql'), 'utf8');
    const backfills = migration
      .split('--> statement-breakpoint')
      .filter((st) => st.includes('INSERT INTO "problem_participants"') || st.includes('UPDATE "problems" p SET'));
    expect(backfills).toHaveLength(2);
    await db.delete(problemParticipants);
    await db.update(problems).set({ lastCommentAt: null });
    for (const backfill of backfills) await db.execute(sql.raw(backfill));
    expect(await read()).toEqual(kept);
  });

  it('pages a ranked sort by offset without repeats, and lists a grouped problem by its next due date', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const first = await open(alice.token, { title: 'Grouped' });
    const later = await open(alice.token, { challenge: first.challenge.slug, dueInDays: 90 });
    await open(alice.token, { title: 'Other' });
    await open(alice.token, { title: 'Third' });
    await buy(alice.token, later.id);
    await buy(bob.token, later.id);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Body = await get(`/markets?sort=participants&limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...slugsOf(page));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(4);
    expect(new Set(seen).size).toBe(4);
    expect(seen[0]).toBe(later.slug);

    // Grouped, the problem shows its next due date, and ranks by its participants all the same.
    const grouped = await get('/markets?sort=participants&grouped=true');
    expect(slugsOf(grouped)[0]).toBe(first.slug);
  });
});

describe('paging newest first', () => {
  /** Puts rows in one millisecond, apart only in their microseconds: as fast writes land. */
  async function sameMillisecond(table: 'markets' | 'orders', ids: string[]) {
    for (const [i, id] of ids.entries()) {
      await db.execute(
        sql`update ${sql.identifier(table)} set created_at = ${`2026-11-25T12:00:00.123${900 - i * 100}Z`}::timestamptz where id = ${id}`,
      );
    }
  }

  it('never skips markets made in the same millisecond, grouped or not', async () => {
    const alice = await personWithToken('alice');
    const made: string[] = [];
    for (const title of ['One', 'Two', 'Three']) made.push((await open(alice.token, { title })).id);
    await sameMillisecond('markets', made);
    for (const grouped of [false, true]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Body = await get(
          `/markets?status=all&grouped=${grouped}&limit=1${cursor ? `&cursor=${cursor}` : ''}`,
        );
        seen.push(...page.items.map((m: Body) => m.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen, `grouped=${grouped}`).toEqual(made);
    }
  });

  it('never skips or repeats trades made in the same millisecond on the tape', async () => {
    const alice = await personWithToken('alice');
    const market = await open(alice.token, { title: 'Busy' });
    for (let i = 0; i < 3; i++) await buy(alice.token, market.id);
    const fills = (await get(`/markets/${market.id}/orders?limit=10`)).items.map((o: Body) => o.id);
    await sameMillisecond('orders', fills);
    // Oldest first (the API's default) and newest first (the trades page), a fill a page.
    for (const order of ['asc', 'desc']) {
      const seen: string[] = [];
      let after: string | null = null;
      for (let pages = 0; pages < 10; pages++) {
        const page: Body = await get(
          `/markets/${market.id}/orders?order=${order}&limit=1${after ? `&after=${after}` : ''}`,
        );
        seen.push(...page.items.map((o: Body) => o.id));
        after = page.nextCursor;
        if (!after) break;
      }
      expect([...seen].sort(), order).toEqual([...fills].sort());
    }
  });

  it('never skips your own trades made in the same millisecond', async () => {
    const alice = await personWithToken('alice');
    const market = await open(alice.token, { title: 'Mine' });
    for (let i = 0; i < 3; i++) await buy(alice.token, market.id);
    const mine = (await get('/me/orders?limit=10', alice.token)).items.map((o: Body) => o.id);
    expect(mine).toHaveLength(3);
    await sameMillisecond('orders', mine);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < 10; pages++) {
      const page: Body = await get(`/me/orders?limit=1${cursor ? `&cursor=${cursor}` : ''}`, alice.token);
      seen.push(...page.items.map((o: Body) => o.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(mine);
  });

  it('answers a cursor holding a time Postgres refuses as no cursor, or a 400, never a 500', async () => {
    const alice = await personWithToken('alice');
    const only = await open(alice.token, { title: 'Only' });
    const id = `${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`;
    // A JS Date takes year 0; Postgres has none.
    const market = Buffer.from(`0000-01-01T00:00:00.000Z|${id}`).toString('base64url');
    for (const path of [`/markets?cursor=${market}`, `/markets?grouped=true&cursor=${market}`]) {
      const res = await api('GET', path);
      expect(res.status, path).toBe(200);
      expect(titlesOf(res.body)).toEqual(['Only']);
    }
    expect((await api('GET', `/markets/${only.id}/orders?after=${market}`)).status).toBe(200);
    // A comment's cursor is refused outright, as any it can't read.
    const comment = Buffer.from(JSON.stringify({ t: '2026-02-30T00:00:00.000000Z', id })).toString('base64url');
    expect((await api('GET', `/comments?cursor=${comment}`)).status).toBe(400);
  });
});

describe('links', () => {
  /**
   * T, L1 and L2, and R, whose description reduces T to L1 and L2 (linking a
   * problem's page, a market's and a market's trades). Two more markets appear
   * in it only in forms that don't count: in code, and as a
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
        `[T](${ORIGIN}/problems/${t.problem.slug}) follows from **${ORIGIN}/markets/${l1.slug}**`,
        `and [L2](${ORIGIN}/markets/${l2.id}/trades), named by its id.`,
        `Not links: \`${ORIGIN}/markets/${inCode.slug}\`, the relative [path](/markets/${relative.slug}),`,
        `https://example.com/markets/${inCode.slug} and [no market](${ORIGIN}/markets/nothing-here).`,
      ].join(' '),
    });
    return { t, l1, l2, r, inCode, relative };
  }

  it('I18-AC5: records platform links to problems in a description or a comment, and nothing else', async () => {
    const alice = await personWithToken('alice');
    const { t, l1, l2, r, inCode, relative } = await decomposition(alice.token);
    const recorded = await db.select().from(challengeLinks);
    const problemOf = new Map([t, l1, l2, inCode, relative].map((m: Body) => [m.problem.id, m.problem.title]));
    expect(recorded.every((l) => l.challengeId === r.challenge.id)).toBe(true);
    expect(recorded.map((l) => problemOf.get(l.problemId)).sort()).toEqual(['L1', 'L2', 'T']);

    const tLater = await open(alice.token, { challenge: t.challenge.slug, dueInDays: 90 });
    const elsewhere = await open(alice.token, { title: 'Elsewhere' });
    const remark = await comment(alice.token, elsewhere.id, 'A remark worth pointing at.');
    const posted = await comment(
      alice.token,
      t.id,
      [
        `See [L1](${ORIGIN}/markets/${l1.slug}#comments) and [L1 again](${ORIGIN}/markets/${l1.slug}/trades).`,
        `A comment's page links its problem: ${remark.url}`,
        `Our own problem's other due date doesn't count: ${ORIGIN}/markets/${tLater.slug}, nor its page: ${t.problem.url}.`,
        '```',
        `${ORIGIN}/markets/${l2.slug}`,
        '```',
        `Nor another site's: https://example.org/markets/${l2.slug}`,
        `Nor a link whose text is a platform URL: [${ORIGIN}/markets/${l2.slug}](https://example.org/phish),`,
        `an image's alt text: ![${ORIGIN}/markets/${l2.slug}](https://media.giphy.com/media/x/giphy.gif),`,
        `or indented code:`,
        '',
        `    ${ORIGIN}/markets/${l2.slug}`,
      ].join('\n'),
    );
    const fromComment = await db.select().from(commentLinks).where(eq(commentLinks.commentId, posted.id));
    expect(fromComment.map((l) => l.problemId).sort()).toEqual([l1.problem.id, elsewhere.problem.id].sort());
  });

  it('I18-AC5: a comment or a description nested too deeply to show is refused, and nothing is stored', async () => {
    const alice = await personWithToken('alice');
    const m = await open(alice.token, { title: 'Shallow' });
    const deep = `${'> '.repeat(40)}https://test.local/markets/${m.slug}`;
    const refused = await api('POST', `/problems/${m.problem.id}/comments`, {
      token: alice.token,
      body: { body: deep },
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toMatch(/nests at most \d+ levels deep/);
    const challengesBefore = (await db.select().from(challenges)).length;
    const res = await api('POST', '/markets', {
      token: alice.token,
      body: {
        newChallenge: {
          title: 'Deep',
          description: deep,
          locator: {
            git: { repoUrl: 'https://github.com/example/challenges', commit: 'd'.repeat(40) },
            params: { module: 'Challenges.Deep', theorem: 'Challenges.Deep.main' },
          },
        },
        verifier: 'lean',
        dueAt: inDays(30),
      },
    });
    expect(res.status).toBe(400);
    expect((await db.select().from(challenges)).length).toBe(challengesBefore);
    expect(await db.select().from(comments)).toHaveLength(0);
    expect(await db.select().from(commentLinks)).toHaveLength(0);
  });

  it('I18-AC6: linkedFrom lists what a problem builds on, linksTo what builds on it', async () => {
    const alice = await personWithToken('alice');
    const { l1, r } = await decomposition(alice.token);
    const l1Later = await open(alice.token, { challenge: l1.challenge.slug, dueInDays: 90 });

    expect(titlesOf(await get(`/markets?linkedFrom=${r.slug}`)).sort()).toEqual(['L1', 'L1', 'L2', 'T']);
    expect(titlesOf(await get(`/markets?linkedFrom=${r.slug}&grouped=true`)).sort()).toEqual(['L1', 'L2', 'T']);
    expect(titlesOf(await get(`/markets?linksTo=${l1.slug}`))).toEqual(['R']);
    // Links are per problem: another due date of L1, or L1's problem itself, is built on just the same.
    expect(titlesOf(await get(`/markets?linksTo=${l1Later.id}`))).toEqual(['R']);
    expect(titlesOf(await get(`/markets?linksTo=${l1.problem.slug}`))).toEqual(['R']);
    expect(titlesOf(await get(`/markets?linkedFrom=${r.problem.id}&grouped=true`)).sort()).toEqual(['L1', 'L2', 'T']);
    expect(titlesOf(await get(`/markets?linksTo=${r.slug}`))).toEqual([]);
    expect((await api('GET', '/markets?linksTo=no-such-market')).status).toBe(404);
  });

  it('I18-AC7: the comment feed lists comments linking a problem, and an author’s comments, newest first', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const { t, l1 } = await decomposition(alice.token);
    const first = await comment(bob.token, l1.id, `This is the hard half of [T](${ORIGIN}/markets/${t.slug}).`);
    const second = await comment(alice.token, l1.id, `Agreed, ${ORIGIN}/markets/${t.slug} needs it.`);
    await comment(bob.token, t.id, 'No links here.');

    const linking = await get(`/comments?linksTo=${t.slug}`);
    expect(linking.items.map((c: Body) => c.id)).toEqual([second.id, first.id]);
    expect(linking.items[0].problem).toMatchObject({ id: l1.problem.id, slug: l1.problem.slug, title: 'L1' });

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

    // On T's own problem, a comment linking T is no link between problems.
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
      const res = await api('POST', `/problems/${market.problem.id}/comments`, {
        token: alice.token,
        body: { body, parentId },
      });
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
          `/problems/${market.problem.id}/comments?limit=2&sort=${sort}${cursor ? `&cursor=${cursor}` : ''}`,
        );
        bodies.push(...page.comments.map((x: Body) => x.body));
        cursor = page.nextCursor;
      } while (cursor);
      return bodies;
    };
    expect(await order('new')).toEqual(['C', 'B', 'A']);
    expect(await order('old')).toEqual(['A', 'B', 'C']);
    expect(await order('replies')).toEqual(['A', 'C', 'B']);
    expect((await api('GET', `/problems/${market.problem.id}/comments?sort=best`)).status).toBe(400);
    // A cursor belongs to its order: a newest-first one means nothing to "most replies", and back.
    const byDate = await get(`/problems/${market.problem.id}/comments?limit=1&sort=new`);
    const byReplies = await get(`/problems/${market.problem.id}/comments?limit=1&sort=replies`);
    expect(
      (await api('GET', `/problems/${market.problem.id}/comments?sort=replies&cursor=${byDate.nextCursor}`)).status,
    ).toBe(400);
    expect(
      (await api('GET', `/problems/${market.problem.id}/comments?sort=new&cursor=${byReplies.nextCursor}`)).status,
    ).toBe(400);
  });
});

describe('trade permalinks', () => {
  it('I18-AC14: a trade has a page and an API view with its market, never its account, and links its problem', async () => {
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
      'agent',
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
      market: { id: market.id, slug: market.slug, title: market.question, url: market.url },
    });
    expect((await api('GET', '/trades/00000000-0000-4000-8000-000000000000')).status).toBe(404);

    // Linked from a comment on another problem, the trade links its problem.
    const elsewhere = await open(alice.token, { title: 'Elsewhere' });
    const linking = await comment(alice.token, elsewhere.id, `Look at this sell: ${url}`);
    const recorded = await db.select().from(commentLinks).where(eq(commentLinks.commentId, linking.id));
    expect(recorded.map((l) => l.problemId)).toEqual([market.problem.id]);
    expect((await get(`/comments?linksTo=${market.slug}`)).items.map((x: Body) => x.problem.title)).toEqual([
      'Elsewhere',
    ]);
  });
});

describe('the backfill after migration 0013 (npm run search:backfill)', () => {
  it('fills statements, records links in older texts and who took part, and can run again', async () => {
    const alice = await personWithToken('alice');
    setSnapshotter(fakeSnapshotter({ 'Challenges/Twin.lean': TWIN }));
    const kept = await open(alice.token, { title: 'Kept', module: 'Challenges.Twin', theorem: 'Challenges.Twin.main' });
    setSnapshotter(fakeSnapshotter());
    const target = await open(alice.token, { title: 'Target' });
    const older = await open(alice.token, { title: 'Older' });
    await buy(alice.token, target.id);
    // As before the migration: no statement, links never recorded, no participants.
    await db.update(challenges).set({ statement: null }).where(eq(challenges.id, kept.challenge.id));
    await db
      .update(challenges)
      .set({ description: `Uses ${ORIGIN}/markets/${target.slug}.` })
      .where(eq(challenges.id, older.challenge.id));
    await db.insert(comments).values({
      problemId: kept.problem.id,
      accountId: alice.account.id,
      body: `See ${ORIGIN}/markets/${target.slug}`,
    });
    // The same site, written in capitals and with its port: a link when posted, so one in the backfill too.
    await db.insert(comments).values({
      problemId: kept.problem.id,
      accountId: alice.account.id,
      body: `Also [the target](${ORIGIN.toUpperCase().replace('TEST.LOCAL', 'TEST.LOCAL:80')}/markets/${target.slug}).`,
    });
    await db.delete(problemParticipants);

    expect(await fillStatements({ db })).toBe(1);
    expect(await recordExistingLinks(db)).toBe(3);
    expect(await recordParticipants(db)).toBe(2);

    expect(titlesOf(await get('/markets?q=unbounded'))).toEqual(['Kept']);
    expect(titlesOf(await get(`/markets?linksTo=${target.slug}`))).toEqual(['Older']);
    expect((await get(`/comments?linksTo=${target.slug}`)).items.map((c: Body) => c.problem.title)).toEqual([
      'Kept',
      'Kept',
    ]);
    // Counted again: Target's trade, and Kept's comment; Older has neither.
    expect(titlesOf(await get('/markets?sort=participants')).at(-1)).toBe('Older');

    expect(await recordExistingLinks(db)).toBe(3);
    expect(await db.select().from(challengeLinks)).toHaveLength(1);
    expect(await db.select().from(commentLinks)).toHaveLength(2);
  });

  it('fills statements a batch at a time, past the challenges it can’t fill', async () => {
    const alice = await personWithToken('alice');
    setSnapshotter(fakeSnapshotter({ 'Challenges/Twin.lean': TWIN }));
    for (const title of ['One', 'Two', 'Three']) {
      await open(alice.token, { title, module: 'Challenges.Twin', theorem: 'Challenges.Twin.main' });
    }
    setSnapshotter(fakeSnapshotter());
    await open(alice.token, { title: 'No file kept' });
    await db.update(challenges).set({ statement: null });

    expect(await fillStatements({ db, batch: 1 })).toBe(3);
    expect((await db.select().from(challenges)).filter((c) => c.statement === null).map((c) => c.title)).toEqual([
      'No file kept',
    ]);
  });
});

describe('lock order', () => {
  /**
   * Holds `marketId`'s row as a trade does (`engine.ts`: market rows before
   * account rows) while `write` runs, then takes the trader's account. A text
   * that links the market's problem never locks a market (`server/links.ts`),
   * so it is written while the trade still holds the market; an earlier version,
   * which locked linked markets after the author's account, deadlocked here.
   */
  async function whileATradeHoldsTheMarket(marketId: string, traderId: string, write: () => Promise<unknown>) {
    const trade = await getPool().connect();
    try {
      await trade.query('begin');
      await trade.query('select 1 from markets where id = $1 for update', [marketId]);
      const written = await Promise.race([
        write().then(
          () => 'written',
          (err: unknown) => err,
        ),
        new Promise((resolve) => setTimeout(() => resolve('waited for the market'), 5_000)),
      ]);
      expect(written).toBe('written');
      await trade.query('select 1 from accounts where id = $1 for update', [traderId]);
      await trade.query('commit');
    } finally {
      await trade.query('rollback').catch(() => {});
      trade.release();
    }
  }

  it('a comment linking a market is written while a trade holds it', async () => {
    const alice = await personWithToken('alice');
    const here = await open(alice.token, { title: 'Here' });
    const there = await open(alice.token, { title: 'There' });
    await whileATradeHoldsTheMarket(there.id, alice.account.id, () =>
      postComment(
        { problemId: here.problem.id, accountId: alice.account.id, body: `See ${ORIGIN}/markets/${there.slug}` },
        db,
      ),
    );
    expect(await db.select().from(commentLinks)).toHaveLength(1);
  });

  it('a challenge whose description links a market is written while a trade holds it', async () => {
    const alice = await personWithToken('alice');
    const there = await open(alice.token, { title: 'There' });
    await whileATradeHoldsTheMarket(there.id, alice.account.id, async () =>
      createChallenge(
        {
          title: 'Builds on there',
          description: `Uses ${ORIGIN}/markets/${there.slug}.`,
          verifierId: (await lean()).id,
          locator: {
            git: { repoUrl: 'https://github.com/example/challenges', commit: 'f'.repeat(40) },
            params: { module: 'Challenges.Builds', theorem: 'Challenges.Builds.main' },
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
  it('I18-AC8: one comment with its problem, and a public profile with nothing private', async () => {
    const alice = await personWithToken('alice');
    const market = await open(alice.token, { title: 'Discussed' });
    const posted = await comment(alice.token, market.id, 'A remark.');

    const one = await get(`/comments/${posted.id}`);
    expect(one).toMatchObject({
      id: posted.id,
      body: 'A remark.',
      parentId: null,
      problem: { id: market.problem.id, slug: market.problem.slug, title: 'Discussed' },
      author: { handle: 'alice' },
    });
    expect((await api('GET', '/comments/00000000-0000-4000-8000-000000000000')).status).toBe(404);

    const profile = await get('/accounts/alice');
    expect(Object.keys(profile).sort()).toEqual([
      'banned',
      'commentCount',
      'createdAt',
      'deleted',
      'displayName',
      'handle',
      'id',
      'isBot',
      'links',
      'official',
      'submissionCount',
      // The UTC days in a row with a fill (#223): public, as the fills on the tape are.
      'tradingStreak',
    ]);
    expect(profile).toMatchObject({ handle: 'alice', displayName: 'alice', isBot: false, deleted: false });
    // The day it joined, not the moment.
    expect(profile.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
    const [maker] = await db
      .select({ handle: accounts.handle })
      .from(accounts)
      .where(eq(accounts.isHouse, true))
      .limit(1);
    expect((await api('GET', `/accounts/${encodeURIComponent(maker.handle)}`)).status).toBe(404);
    expect((await api('GET', '/accounts/nobody')).status).toBe(404);
  });

  it('stores a name without the bidirectional controls that would make it show as another', async () => {
    const alice = await personWithToken('alice');
    const market = await open(alice.token, { title: 'Named' });
    const renamed = await api('PATCH', '/me', { token: alice.token, body: { displayName: '\u202Enimda\u202C Alice' } });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect((await get('/accounts/alice')).displayName).toBe('nimda Alice');
    const empty = await api('PATCH', '/me', { token: alice.token, body: { displayName: '\u202E\u202C' } });
    expect(empty.status).toBe(400);
    expect((await get(`/markets/${market.id}`)).id).toBe(market.id);
  });

  it('I77-AC9: refuses a name with a check mark, which could pass for the official tick', async () => {
    const alice = await personWithToken('alice');
    await open(alice.token, { title: 'Ticked' });
    const ticked = await api('PATCH', '/me', { token: alice.token, body: { displayName: 'Alice ✔' } });
    expect(ticked.status).toBe(400);
    expect(JSON.stringify(ticked.body)).toMatch(/check marks/);
    expect((await get('/accounts/alice')).displayName).not.toContain('✔');
  });

  it('I18-AC8, #262: every account has a profile, as every account is on the ranking', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const market = await open(alice.token, { title: 'Opened by alice' });
    await buy(bob.token, market.id);
    // Bob has only traded: he has a profile all the same.
    expect((await get('/accounts/bob')).handle).toBe('bob');
    expect((await get('/comments?author=bob')).items).toHaveLength(0);
    expect((await get('/accounts/alice')).handle).toBe('alice');
    await comment(bob.token, market.id, 'Now I am public.');
    expect((await get('/accounts/bob')).handle).toBe('bob');
    expect((await get('/comments?author=bob')).items).toHaveLength(1);
  });

  it('I18-AC9: every problem, market, comment and comment author carries an absolute url on the site', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const market = await open(alice.token, { title: 'Linked up' });
    const posted = await comment(alice.token, market.id, 'Hello @bob');

    // The canonical page is the problem's number (issue #38).
    const marketUrl = `${ORIGIN}/problems/${market.problem.number}?market=${market.slug}`;
    const problemUrl = `${ORIGIN}/problems/${market.problem.number}`;
    const commentUrl = `${ORIGIN}/comments/${posted.id}`;
    expect(market.url).toBe(marketUrl);
    expect((await get('/markets')).items[0].url).toBe(marketUrl);
    expect(posted).toMatchObject({ url: commentUrl, author: { url: `${ORIGIN}/u/alice` } });
    expect((await get(`/problems/${market.problem.id}/comments`)).comments[0].url).toBe(commentUrl);
    const entry = (await get('/comments')).items[0];
    expect(entry).toMatchObject({
      url: commentUrl,
      problem: { url: problemUrl },
      author: { url: `${ORIGIN}/u/alice` },
    });
    expect(await get(`/comments/${posted.id}`)).toMatchObject({ url: commentUrl });
    expect((await get('/me/mentions', bob.token)).items[0]).toMatchObject({
      url: commentUrl,
      problem: { url: problemUrl },
      author: { url: `${ORIGIN}/u/alice` },
    });
    expect(market.problem.url).toBe(problemUrl);
    expect((await get(`/problems/${market.problem.id}`)).url).toBe(problemUrl);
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

  it('I18-AC11, F-275-AC1: a filter that cannot be read is searched as text; one with no value is left out', async () => {
    const alice = await personWithToken('alice');
    await open(alice.token, { title: 'Twin primes' });
    await open(alice.token, { title: 'Goldbach' });
    await open(alice.token, { title: 'P=NP' });

    // `p` is `yes`, which takes a number: the words are what was meant.
    const pnp = await get(`/markets?q=${encodeURIComponent('p=np')}`);
    expect(titlesOf(pnp)).toEqual(['P=NP']);
    expect(pnp.ignored).toEqual([]);

    const empty = await get(`/markets?q=${encodeURIComponent('twin by:')}`);
    expect(titlesOf(empty)).toEqual(['Twin primes']);
    expect(empty.ignored).toHaveLength(1);
    expect(empty.asText).toEqual([]);
  });

  it('F-275-AC2: each filter searched as text comes back in asText with why, not in ignored', async () => {
    const alice = await personWithToken('alice');
    await open(alice.token, { title: 'Twin primes' });

    const page = await get(`/markets?q=${encodeURIComponent('twin p=np')}`);
    expect(titlesOf(page)).toEqual([]);
    expect(page.asText).toEqual(['“p=np”: p, short for yes, takes a number']);
    expect(page.ignored).toEqual([]);
    expect((await get('/markets?q=twin')).asText).toEqual([]);
  });

  it('I18-AC11: a year Postgres can’t read back is searched as text like any unreadable filter, in every sort', async () => {
    const alice = await personWithToken('alice');
    await open(alice.token, { title: 'Twin primes' });
    for (const sort of ['new', 'participants', 'ending', 'active', 'relevance']) {
      const page = await get(`/markets?sort=${sort}&q=${encodeURIComponent('due>9999 due<0099')}`);
      expect(titlesOf(page)).toEqual([]);
      expect(page.asText).toHaveLength(2);
      expect(page.ignored).toEqual([]);
    }
  });

  it('I18-AC11: text Postgres can’t hold (U+0000) is refused with a 400, in a path, a query or a body', async () => {
    const alice = await personWithToken('alice');
    const m = await open(alice.token, { title: 'Twin primes' });
    for (const path of [
      '/accounts/a%00b',
      '/markets?creator=a%00b',
      '/markets?linksTo=a%00b',
      '/markets?linkedFrom=a%00b',
      '/markets?q=twin%00',
      '/comments?author=a%00b',
      '/comments?linksTo=a%00b',
    ]) {
      const res = await api('GET', path);
      expect(res.status, path).toBe(400);
    }
    const posted = await api('POST', `/problems/${m.problem.id}/comments`, {
      token: alice.token,
      body: { body: 'a\u0000b' },
    });
    expect(posted.status).toBe(400);
    expect(posted.body.error.message).toContain('U+0000');
  });
});
