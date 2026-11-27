import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, personWithToken } from './api-client';
import { sql } from 'drizzle-orm';
import { closePool, db, makeChallenge, makeVerifier, resetDatabase } from './helpers';

/**
 * Issue #68: proofs are submitted from their problem's own page, and all of it
 * is in the API: a problem lists the submissions that decide its markets, and
 * every submission has a permalink.
 */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const hex = (char: string, length: number) => char.repeat(length);
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

async function market(token: string, challenge: string, days: number) {
  const res = await api('POST', '/markets', { token, body: { challenge, verifier: 'lean', dueAt: inDays(days) } });
  expect(res.status).toBe(201);
  return res.body as { id: string; problem: { id: string; number: number } };
}

const locator = (commitChar: string) => ({
  git: { repoUrl: 'https://github.com/example/solution', commit: hex(commitChar, 40) },
  params: { module: 'Solution' },
});

describe('proof submissions (issue #68)', () => {
  it('I68-AC2: a problem lists every submission on its challenges, newest first, and nothing else', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await makeVerifier('lean');
    const twin = await makeChallenge('twin');
    const other = await makeChallenge('other');
    const sooner = await market(alice.token, twin.slug, 30);
    const later = await market(alice.token, twin.slug, 300);
    const elsewhere = await market(alice.token, other.slug, 30);
    expect(later.problem.id).toBe(sooner.problem.id);
    expect(elsewhere.problem.id).not.toBe(sooner.problem.id);

    // To any open market on the problem: the same submission counts for all of them.
    const first = await api('POST', `/markets/${sooner.id}/submissions`, {
      token: bob.token,
      body: { locator: locator('b') },
    });
    const second = await api('POST', `/markets/${later.id}/submissions`, {
      token: bob.token,
      body: { locator: locator('c') },
    });
    const unrelated = await api('POST', `/markets/${elsewhere.id}/submissions`, {
      token: bob.token,
      body: { locator: locator('d') },
    });
    expect([first.status, second.status, unrelated.status]).toEqual([201, 201, 201]);

    // Public: no token. By id or by number.
    for (const ref of [sooner.problem.id, String(sooner.problem.number)]) {
      const listed = await api('GET', `/problems/${ref}/submissions`);
      expect(listed.status).toBe(200);
      expect(listed.body.items.map((s: { id: string }) => s.id)).toEqual([second.body.id, first.body.id]);
    }
    const paged = await api('GET', `/problems/${sooner.problem.id}/submissions?limit=1`);
    expect(paged.body.items).toHaveLength(1);
    const rest = await api(
      'GET',
      `/problems/${sooner.problem.id}/submissions?limit=1&cursor=${encodeURIComponent(paged.body.nextCursor)}`,
    );
    expect(rest.body.items.map((s: { id: string }) => s.id)).toEqual([first.body.id]);
    expect((await api('GET', `/problems/${sooner.problem.id}/submissions?status=passed`)).body.items).toEqual([]);
    expect((await api('GET', `/problems/${elsewhere.problem.id}/submissions`)).body.items).toHaveLength(1);
    expect((await api('GET', '/problems/nope/submissions')).status).toBe(404);
    expect((await api('POST', `/problems/${sooner.problem.id}/submissions`, { token: bob.token })).status).toBe(405);
  });

  it('pages submissions made in the same millisecond without skipping one', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await makeVerifier('lean');
    const twin = await makeChallenge('twin');
    const on = await market(alice.token, twin.slug, 30);
    const made: string[] = [];
    for (const char of ['b', 'c', 'e']) {
      const res = await api('POST', `/markets/${on.id}/submissions`, {
        token: bob.token,
        body: { locator: locator(char) },
      });
      expect(res.status).toBe(201);
      made.push(res.body.id);
    }
    // One millisecond, apart only in microseconds, newest first as listed.
    const newestFirst = made.toReversed();
    for (const [i, id] of newestFirst.entries()) {
      await db.execute(
        sql`update submissions set created_at = ${`2026-11-25T12:00:00.123${900 - i * 100}Z`}::timestamptz where id = ${id}`,
      );
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < 10; pages++) {
      const page = await api(
        'GET',
        `/problems/${on.problem.id}/submissions?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      seen.push(...page.body.items.map((s: { id: string }) => s.id));
      cursor = page.body.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(newestFirst);
  });

  it('I68-AC3: every submission carries its permalink, and the same commit again returns it', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await makeVerifier('lean');
    const challenge = await makeChallenge('perma');
    const m = await market(alice.token, challenge.slug, 30);
    const sub = await api('POST', `/markets/${m.id}/submissions`, {
      token: bob.token,
      body: { locator: locator('e') },
    });
    expect(sub.status).toBe(201);
    expect(sub.body.url).toBe(`http://test.local/submissions/${sub.body.id}`);
    expect((await api('GET', `/submissions/${sub.body.id}`)).body.url).toBe(sub.body.url);
    expect((await api('GET', `/problems/${m.problem.id}/submissions`)).body.items[0].url).toBe(sub.body.url);
    const again = await api('POST', `/markets/${m.id}/submissions`, {
      token: bob.token,
      body: { locator: locator('e') },
    });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(sub.body.id);
  });

  it('I68-AC5: the new route is in the OpenAPI document', async () => {
    const doc = await api('GET', '/openapi.json');
    expect(doc.body.paths['/problems/{id}/submissions'].get).toBeDefined();
  });
});
