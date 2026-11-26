import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { asc, sql } from 'drizzle-orm';
import { problems } from '@/db/schema';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

/** Issue #38: problems get a short id, `P<number>`, counting up from 100. */

beforeEach(async () => {
  await resetDatabase();
  // `truncate` keeps the sequence: start again at 100, as a fresh database would.
  await db.execute(sql`alter table problems alter column number restart with 100`);
}, 60_000);

afterAll(async () => {
  await closePool();
});

async function market(creatorId: string, slug: string, title = slug) {
  const m = await makeMarket(creatorId, slug, title);
  const view = (await api('GET', `/markets/${m.marketId}`)).body;
  return { id: m.marketId, slug: m.slug, problem: view.problem as { id: string; number: number; slug: string } };
}

async function post(token: string, problemId: string, body: string) {
  const res = await api('POST', `/problems/${problemId}/comments`, { token, body: { body } });
  expect(res.status).toBe(201);
  return res.body;
}

describe('problem numbers', () => {
  it('I38: count up from 100 in creation order, and the API returns and takes them', async () => {
    const alice = await personWithToken('alice');
    const one = await market(alice.account.id, 'one', 'One');
    const two = await market(alice.account.id, 'two', 'Two');
    expect([one.problem.number, two.problem.number]).toEqual([100, 101]);

    const byNumber = await api('GET', '/problems/101');
    expect(byNumber.status).toBe(200);
    expect(byNumber.body).toMatchObject({
      id: two.problem.id,
      number: 101,
      url: 'http://test.local/problems/101',
      shareUrl: 'http://test.local/p/two',
    });
    expect((await api('GET', '/problems/P101')).body.id).toBe(two.problem.id);
    expect((await api('GET', '/problems/p101')).body.id).toBe(two.problem.id);
    expect((await api('GET', '/problems/two')).body.id).toBe(two.problem.id);
    expect((await api('GET', '/problems/999')).status).toBe(404);

    // Wherever a problem is named, with its number.
    const c = await post(alice.token, one.problem.id, 'hi');
    expect((await api('GET', `/comments/${c.id}`)).body.problem).toMatchObject({ number: 100 });
    expect((await api('GET', '/accounts/alice/comments')).body.items[0].problem).toMatchObject({ number: 100 });
    expect((await api('GET', `/markets/${one.id}`)).body.url).toBe(`http://test.local/problems/100?market=${one.slug}`);
  });

  it('I38: a slug never looks like a number', async () => {
    const alice = await personWithToken('alice');
    const digits = await market(alice.account.id, '123');
    const prefixed = await market(alice.account.id, 'p42');
    expect(digits.problem.slug).toBe('123-problem');
    expect(prefixed.problem.slug).toBe('p42-problem');
    // So `123` is always a number: problem 123 does not exist.
    expect((await api('GET', '/problems/123')).status).toBe(404);
    expect((await api('GET', '/problems/123-problem')).body.id).toBe(digits.problem.id);
  });

  it('I38: the migration numbers existing problems in creation order from 100, and new ones follow', async () => {
    const alice = await personWithToken('alice');
    for (const slug of ['a', 'b', 'c', '77']) await market(alice.account.id, slug);
    // As before the migration: numbers in another order, and a slug that looks like a number.
    await db.execute(sql`update problems set number = 1000 + (100000 - number)`);
    await db.execute(sql`update problems set slug = '77' where slug = '77-problem'`);

    const migration = readFileSync(join(process.cwd(), 'drizzle/0015_problem_numbers.sql'), 'utf8');
    const steps = migration
      .split('--> statement-breakpoint')
      .filter((st) => /^\s*(--[^\n]*\n\s*)*(UPDATE|SELECT setval)/.test(st));
    expect(steps).toHaveLength(3);
    for (const step of steps) await db.execute(sql.raw(step));

    const rows = await db.select().from(problems).orderBy(asc(problems.createdAt), asc(problems.id));
    expect(rows.map((r) => r.number)).toEqual([100, 101, 102, 103]);
    expect(rows.map((r) => r.slug)).toEqual(['a', 'b', 'c', '77-problem']);
    const next = await market(alice.account.id, 'd');
    expect(next.problem.number).toBe(104);
  });

  it('I38: `P123` in a comment links to the problem and is recorded as a link; not in code, nor an unknown number', async () => {
    const alice = await personWithToken('alice');
    const target = await market(alice.account.id, 'target', 'Target');
    const other = await market(alice.account.id, 'other', 'Other');
    const n = target.problem.number;

    await post(alice.token, other.problem.id, `Builds on P${n}, see there.`);
    await post(alice.token, other.problem.id, `Not a link: \`P${n}\`, step P1, MP${n}, P${n}0x.`);
    await post(alice.token, other.problem.id, 'Nothing there: P999.');
    const linking = (await api('GET', `/comments?linksTo=${target.problem.id}`)).body.items;
    expect(linking.map((c: { body: string }) => c.body)).toEqual([`Builds on P${n}, see there.`]);

    // And a link to the problem's number page or its share link counts, as its old page did.
    await post(
      alice.token,
      other.problem.id,
      `[here](http://test.local/problems/${n}) and [there](http://test.local/p/target)`,
    );
    expect((await api('GET', `/comments?linksTo=P${n}`)).body.items).toHaveLength(2);
  });

  it('I38: search finds a problem by its short id', async () => {
    const alice = await personWithToken('alice');
    await market(alice.account.id, 'first', 'First');
    const second = await market(alice.account.id, 'second', 'Second');
    const found = await api('GET', `/markets?q=P${second.problem.number}`);
    expect(found.body.items.map((m: { id: string }) => m.id)).toEqual([second.id]);
    const lower = await api('GET', `/markets?q=p${second.problem.number}&grouped=true`);
    expect(lower.body.items.map((m: { id: string }) => m.id)).toEqual([second.id]);
  });
});
