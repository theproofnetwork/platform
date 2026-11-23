import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { challenges, markets, verifiers } from '@/db/schema';
import { createMarket } from '@/server/engine';
import { countMarkets } from '@/server/views';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, makeVerifier, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const DAY = 86_400_000;

/** A market on a new challenge titled `title`, due `dueInDays` from now (negative: already closed). */
async function market(creatorId: string, verifierId: string, title: string, dueInDays = 30) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const challenge = await makeChallenge(slug);
  await db.update(challenges).set({ title }).where(eq(challenges.id, challenge.id));
  const now = Date.now();
  const created = await createMarket(
    {
      challengeId: challenge.id,
      verifierId,
      creatorId,
      dueAt: new Date(now + dueInDays * DAY),
      now: dueInDays < 0 ? new Date(now + (dueInDays - 30) * DAY) : undefined,
    },
    db,
  );
  const [row] = await db.select().from(markets).where(eq(markets.id, created.marketId));
  return row;
}

const titles = (body: { items: { challenge: { title: string } }[] }) => body.items.map((m) => m.challenge.title).sort();

describe('browsing markets', () => {
  it('searches challenge titles and Lean names, with a prefix match on the last word', async () => {
    const alice = await personWithToken('alice');
    const lean = await makeVerifier();
    await market(alice.account.id, lean.id, 'Twin prime conjecture');
    await market(alice.account.id, lean.id, 'Goldbach conjecture');
    await market(alice.account.id, lean.id, 'Riemann hypothesis');

    expect(titles((await api('GET', '/markets?q=conjecture')).body)).toEqual([
      'Goldbach conjecture',
      'Twin prime conjecture',
    ]);
    expect(titles((await api('GET', '/markets?q=riem')).body)).toEqual(['Riemann hypothesis']);
    expect(titles((await api('GET', '/markets?q=conjecture%20-twin')).body)).toEqual(['Goldbach conjecture']);
    // `makeChallenge` names the theorem `Challenges.twin_prime_conjecture`.
    expect(titles((await api('GET', '/markets?q=twin_prime')).body)).toEqual(['Twin prime conjecture']);
    expect((await api('GET', '/markets?q=%22unbalanced')).status).toBe(200);
  });

  it('filters by open, closed (past the due date), resolved and all', async () => {
    const alice = await personWithToken('alice');
    const lean = await makeVerifier();
    await market(alice.account.id, lean.id, 'Later');
    await market(alice.account.id, lean.id, 'Past', -1);
    const done = await market(alice.account.id, lean.id, 'Done');
    await db.update(markets).set({ status: 'resolved', resolvedAt: new Date() }).where(eq(markets.id, done.id));

    expect(titles((await api('GET', '/markets?status=open')).body)).toEqual(['Later']);
    expect(titles((await api('GET', '/markets?status=closed')).body)).toEqual(['Past']);
    expect(titles((await api('GET', '/markets?status=resolved')).body)).toEqual(['Done']);
    expect(titles((await api('GET', '/markets?status=all')).body)).toEqual(['Done', 'Later', 'Past']);
  });

  it('applies the search syntax: fields, comparisons, dates, OR and negation', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const lean = await makeVerifier('lean');
    // `makeVerifier` gives every verifier the same locator: move the first one aside.
    await db.update(verifiers).set({ folder: 'verifiers/lean-1' }).where(eq(verifiers.id, lean.id));
    const other = await makeVerifier('coq-ish');
    const twin = await market(alice.account.id, lean.id, 'Twin prime conjecture', 400);
    await market(bob.account.id, other.id, 'Goldbach conjecture', 40);
    const past = await market(alice.account.id, lean.id, 'Riemann hypothesis', -2);
    await db
      .update(challenges)
      .set({ repoUrl: 'https://github.com/leanprover-community/mathlib4' })
      .where(eq(challenges.slug, 'riemann-hypothesis'));
    for (let i = 0; i < 3; i++) {
      const fill = await api('POST', `/markets/${twin.id}/orders`, {
        token: bob.token,
        body: { outcome: 'yes', sharesMicro: '20000000', maxCostMicro: '100000000' },
      });
      expect(fill.status).toBe(201);
    }
    const search = async (q: string) => titles((await api('GET', `/markets?q=${encodeURIComponent(q)}`)).body);

    expect(await search('title:goldbach')).toEqual(['Goldbach conjecture']);
    expect(await search('title!=conjecture')).toEqual(['Riemann hypothesis']);
    expect(await search('theorem:twin_prime')).toEqual(['Twin prime conjecture']);
    expect(await search('verifier:coq')).toEqual(['Goldbach conjecture']);
    expect(await search('by:bob')).toEqual(['Goldbach conjecture']);
    expect(await search('repo:mathlib4')).toEqual(['Riemann hypothesis']);
    expect(await search('status:closed')).toEqual(['Riemann hypothesis']);
    expect(await search('-status:closed conjecture')).toEqual(['Goldbach conjecture', 'Twin prime conjecture']);
    expect(await search('trades>=3')).toEqual(['Twin prime conjecture']);
    expect(await search('yes>60')).toEqual(['Twin prime conjecture']);
    expect(await search('volume>0')).toEqual(['Twin prime conjecture']);
    const soon = new Date(Date.now() + 40 * DAY).toISOString().slice(0, 10);
    expect(await search(`due:${soon}`)).toEqual(['Goldbach conjecture']);
    expect(await search(`due<${soon}`)).toEqual(['Riemann hypothesis']);
    expect(await search(`due>${soon}`)).toEqual(['Twin prime conjecture']);
    expect(await search('(verifier:coq OR riemann) -twin')).toEqual(['Goldbach conjecture', 'Riemann hypothesis']);
    expect(past.status).toBe('open');
  });

  it('follows and unfollows, and lists followed and held markets', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const lean = await makeVerifier();
    const a = await market(alice.account.id, lean.id, 'Alpha');
    const b = await market(alice.account.id, lean.id, 'Beta');
    await market(alice.account.id, lean.id, 'Gamma');

    expect((await api('GET', '/markets?following=true')).status).toBe(401);
    expect((await api('PUT', `/markets/${a.id}/follow`)).status).toBe(401);

    const put = await api('PUT', `/markets/${a.slug}/follow`, { token: bob.token });
    expect(put.status).toBe(200);
    expect(put.body.following).toBe(true);
    expect((await api('PUT', `/markets/${a.id}/follow`, { token: bob.token })).status).toBe(200);
    expect((await api('GET', `/markets/${a.id}/follow`, { token: bob.token })).body.following).toBe(true);

    const fill = await api('POST', `/markets/${b.id}/orders`, {
      token: bob.token,
      body: { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '1000000' },
    });
    expect(fill.status).toBe(201);

    expect(titles((await api('GET', '/markets?following=true', { token: bob.token })).body)).toEqual(['Alpha']);
    expect(titles((await api('GET', '/markets?held=true', { token: bob.token })).body)).toEqual(['Beta']);
    expect(titles((await api('GET', '/markets?following=false&held=false', { token: bob.token })).body)).toEqual([
      'Gamma',
    ]);
    expect(titles((await api('GET', '/markets?following=true', { token: alice.token })).body)).toEqual([]);

    const del = await api('DELETE', `/markets/${a.id}/follow`, { token: bob.token });
    expect(del.body.following).toBe(false);
    expect(titles((await api('GET', '/markets?following=true', { token: bob.token })).body)).toEqual([]);
  });
  it('groups due dates of one question: grouped lists its next deadline, open first, and counts one row', async () => {
    const alice = await personWithToken('alice');
    const lean = await makeVerifier();
    const first = await market(alice.account.id, lean.id, 'Collatz conjecture', 365);
    const now = Date.now();
    const due = (days: number, dueAt = new Date(now + days * DAY)) =>
      createMarket(
        {
          challengeId: first.challengeId,
          verifierId: lean.id,
          creatorId: alice.account.id,
          dueAt,
          now: days < 0 ? new Date(now + (days - 30) * DAY) : undefined,
        },
        db,
      );
    const soon = await due(30);
    await due(5 * 365);
    await due(-2); // closed: past its due date
    await market(alice.account.id, lean.id, 'Twin prime conjecture');

    const all = (await api('GET', '/markets?status=all&grouped=true')).body;
    expect(titles(all)).toEqual(['Collatz conjecture', 'Twin prime conjecture']);
    // The next deadline among open markets, not the closed one that was due earlier.
    expect(all.items.find((m: { challenge: { title: string } }) => m.challenge.title === 'Collatz conjecture').id).toBe(
      soon.marketId,
    );
    // Ungrouped, every due date is a row; `challenge` and `verifier` list a question's due dates.
    expect((await api('GET', '/markets?status=all')).body.items).toHaveLength(5);
    expect(
      (await api('GET', `/markets?status=all&challenge=${first.challengeId}&verifier=${lean.id}`)).body.items,
    ).toHaveLength(4);
    expect(await countMarkets({ status: 'all', grouped: true }, db)).toBe(2);
    expect(await countMarkets({ status: 'closed', grouped: true }, db)).toBe(1);
    // A filter narrows the question’s markets before one is picked.
    const closed = (await api('GET', '/markets?status=closed&grouped=true')).body.items;
    expect(closed).toHaveLength(1);
    expect(closed[0].status).toBe('closed');
  });
});
