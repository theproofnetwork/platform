import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { commentVotes, comments, markets } from '@/db/schema';
import { postComment } from '@/server/comments';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

/**
 * Issue #365: up and down votes on comments, and "Top". One vote per account and comment, changeable and removable;
 * the score kept on the comment moves in the vote's own transaction; the sort applies to the replies inside their
 * parent (#197).
 */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

type Person = Awaited<ReturnType<typeof personWithToken>>;

/** Alice has a market and the comments; the others vote. */
async function setup(voters = ['bob', 'carol', 'dave']) {
  const alice = await personWithToken('alice');
  const others: Person[] = [];
  for (const name of voters) others.push(await personWithToken(name));
  const market = await makeMarket(alice.account.id, 'two-plus-two', 'Two plus two');
  const view = await api('GET', `/markets/${market.marketId}`);
  return { alice, others, market, problemId: view.body.problem.id as string };
}

/** A comment as a person posts it from the site, so it is a comment by a person. */
async function post(author: Person, problemId: string, body: string, parentId?: string) {
  return postComment({ problemId, accountId: author.account.id, body, parentId, via: 'web' }, db);
}

const vote = (who: Person, id: string, value: unknown) =>
  api('POST', `/comments/${id}/vote`, { token: who.token, body: { value } });

/** The score on the comment and the sum of the vote rows: they must agree. */
async function scores(id: string) {
  const [row] = await db.select({ score: comments.score }).from(comments).where(eq(comments.id, id));
  const [sum] = await db
    .select({ total: sql<number>`coalesce(sum(${commentVotes.value}), 0)::int` })
    .from(commentVotes)
    .where(eq(commentVotes.commentId, id));
  return { kept: row.score, rows: sum.total };
}

describe('voting on a comment (#365)', () => {
  it('F-365-AC1: a vote is up, down or taken back; the same vote again changes nothing', async () => {
    const { alice, others, problemId } = await setup();
    const [bob] = others;
    const c = await post(alice, problemId, 'Is it true?');

    const up = await vote(bob, c.id, 1);
    expect(up.status).toBe(200);
    expect(up.body).toEqual({ score: 1, myVote: 1 });
    // Again: the same vote, no second one.
    expect((await vote(bob, c.id, 1)).body).toEqual({ score: 1, myVote: 1 });
    expect(await scores(c.id)).toEqual({ kept: 1, rows: 1 });

    // Changed: down is two less than up.
    expect((await vote(bob, c.id, -1)).body).toEqual({ score: -1, myVote: -1 });
    expect(await scores(c.id)).toEqual({ kept: -1, rows: -1 });

    // Taken back, twice: nothing is left.
    expect((await vote(bob, c.id, 0)).body).toEqual({ score: 0, myVote: 0 });
    expect((await vote(bob, c.id, 0)).body).toEqual({ score: 0, myVote: 0 });
    expect(await scores(c.id)).toEqual({ kept: 0, rows: 0 });
    expect(await db.select().from(commentVotes)).toEqual([]);
  });

  it('F-365-AC2: the score is up votes minus down votes, whoever votes (agents’ votes count too)', async () => {
    const { alice, others, problemId } = await setup(['bob', 'carol', 'dave', 'erin']);
    const [bob, carol, dave, erin] = others;
    const c = await post(alice, problemId, 'Is it true?');

    expect((await vote(bob, c.id, 1)).body.score).toBe(1);
    expect((await vote(carol, c.id, 1)).body.score).toBe(2);
    expect((await vote(dave, c.id, -1)).body.score).toBe(1);
    expect((await vote(erin, c.id, -1)).body.score).toBe(0);
    expect((await vote(erin, c.id, 1)).body.score).toBe(2);
    expect((await vote(bob, c.id, 0)).body.score).toBe(1);
    expect((await vote(carol, c.id, -1)).body.score).toBe(-1);
    expect(await scores(c.id)).toEqual({ kept: -1, rows: -1 });
    // Votes of different comments don't mix.
    const other = await post(alice, problemId, 'Another one');
    await vote(bob, other.id, 1);
    expect(await scores(c.id)).toEqual({ kept: -1, rows: -1 });
    expect(await scores(other.id)).toEqual({ kept: 1, rows: 1 });
  });

  it('F-365-AC3: a vote on your own comment is refused, and counts for nothing', async () => {
    const { alice, others, problemId } = await setup();
    const c = await post(alice, problemId, 'Mine');
    for (const value of [1, -1, 0]) {
      const res = await vote(alice, c.id, value);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
    // A reply of someone else's is another comment: the author of the parent may vote on it.
    const reply = await post(others[0], problemId, 'A reply', c.id);
    expect((await vote(alice, reply.id, 1)).body).toEqual({ score: 1, myVote: 1 });
    expect((await vote(others[0], reply.id, 1)).status).toBe(403);
    expect(await scores(c.id)).toEqual({ kept: 0, rows: 0 });
  });

  it('F-365-AC4: a removed comment can’t be voted on, and shows no score; its replies can', async () => {
    const { alice, others, problemId } = await setup();
    const [bob, carol] = others;
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const top = await post(alice, problemId, 'To be removed');
    const reply = await post(carol, problemId, 'Stays', top.id);
    await vote(bob, top.id, 1);
    expect((await vote(bob, reply.id, 1)).status).toBe(200);

    expect(
      (await api('DELETE', `/admin/comments/${top.id}`, { token: admin.token, body: { reason: 'spam' } })).status,
    ).toBe(200);
    for (const value of [1, -1, 0]) {
      const res = await vote(carol, top.id, value);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    }
    // The stub shows no votes (as it shows no reactions); the kept score is left as it was, for the record.
    const list = await api('GET', `/problems/${problemId}/comments`, { token: bob.token });
    const stub = list.body.comments.find((c: { id: string }) => c.id === top.id);
    expect(stub).toMatchObject({ removed: true, score: 0, myVote: 0 });
    expect(list.body.replies.find((c: { id: string }) => c.id === reply.id)).toMatchObject({ score: 1, myVote: 1 });
    expect((await scores(top.id)).kept).toBe(1);
  });

  it('F-365-AC5: the value is 1, -1 or 0; signed out, and a read-only key, can’t vote', async () => {
    const { alice, others, problemId } = await setup();
    const [bob] = others;
    const readOnly = await personWithToken('reader', ['read']);
    const c = await post(alice, problemId, 'Is it true?');

    for (const value of [2, -2, 0.5, '1', 'up', null]) expect((await vote(bob, c.id, value)).status).toBe(400);
    expect((await api('POST', `/comments/${c.id}/vote`, { token: bob.token, body: {} })).status).toBe(400);
    expect((await api('POST', `/comments/${c.id}/vote`, { token: bob.token })).status).toBe(400);
    expect((await api('POST', `/comments/${c.id}/vote`, { body: { value: 1 } })).status).toBe(401);
    expect((await vote(readOnly, c.id, 1)).status).toBe(403);
    expect((await vote(bob, '00000000-0000-4000-8000-000000000000', 1)).status).toBe(404);
    expect((await vote(bob, 'not-an-id', 1)).status).toBe(400);
    expect((await api('PUT', `/comments/${c.id}/vote`, { token: bob.token, body: { value: 1 } })).status).toBe(405);
    expect(await scores(c.id)).toEqual({ kept: 0, rows: 0 });
  });

  it('F-365-AC6: voting stays open on a resolved market, and a banned account’s earlier votes still count', async () => {
    const { alice, others, market, problemId } = await setup();
    const [bob, carol] = others;
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const c = await post(alice, problemId, 'Is it true?');
    expect((await vote(bob, c.id, 1)).body.score).toBe(1);
    expect((await vote(carol, c.id, 1)).body.score).toBe(2);

    await db.update(markets).set({ status: 'resolved' }).where(eq(markets.id, market.marketId));
    expect((await vote(await personWithToken('erin'), c.id, 1)).body.score).toBe(3);

    // Banned: the votes it cast stay in the score (never recomputed), and it can cast no more.
    expect((await api('POST', '/accounts/bob/ban', { token: admin.token, body: { reason: 'spam' } })).status).toBe(200);
    expect((await scores(c.id)).kept).toBe(3);
    const refused = await vote(bob, c.id, -1);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('account_banned');
    expect(await scores(c.id)).toEqual({ kept: 3, rows: 3 });
    const [kept] = await db
      .select()
      .from(commentVotes)
      .where(and(eq(commentVotes.commentId, c.id), eq(commentVotes.accountId, bob.account.id)));
    expect(kept.value).toBe(1);
  });

  it('F-365-AC7: the score and your own vote show wherever a comment does', async () => {
    const { alice, others, problemId } = await setup();
    const [bob, carol] = others;
    const top = await post(alice, problemId, 'Top');
    const reply = await post(alice, problemId, 'Reply', top.id);
    await vote(bob, top.id, 1);
    await vote(carol, top.id, 1);
    await vote(bob, reply.id, -1);

    // The discussion: the score for everyone, `myVote` only for the viewer (0 signed out).
    for (const [who, mine] of [
      [bob, { top: 1, reply: -1 }],
      [carol, { top: 1, reply: 0 }],
      [alice, { top: 0, reply: 0 }],
      [undefined, { top: 0, reply: 0 }],
    ] as const) {
      const list = await api('GET', `/problems/${problemId}/comments`, { token: who?.token });
      expect(list.body.comments[0]).toMatchObject({ id: top.id, score: 2, myVote: mine.top });
      expect(list.body.replies[0]).toMatchObject({ id: reply.id, score: -1, myVote: mine.reply });
    }
    const thread = await api('GET', `/comments/${reply.id}/thread`, { token: bob.token });
    expect(thread.body.ancestors[0]).toMatchObject({ id: top.id, score: 2, myVote: 1 });
    expect(thread.body.comment).toMatchObject({ id: reply.id, score: -1, myVote: -1 });
    const replies = await api('GET', `/comments/${top.id}/replies`, { token: bob.token });
    expect(replies.body.replies[0]).toMatchObject({ id: reply.id, score: -1, myVote: -1 });
    // The feed and a comment's own page carry the score, never anyone's vote.
    const feed = await api('GET', '/comments');
    expect(feed.body.items.map((c: { id: string; score: number }) => [c.id, c.score])).toEqual([
      [reply.id, -1],
      [top.id, 2],
    ]);
    const one = await api('GET', `/comments/${top.id}`);
    expect(one.body.score).toBe(2);
    expect(JSON.stringify(one.body)).not.toContain('myVote');
    // Nobody else's vote shows, only the number: carol voted, and her handle is nowhere in what bob reads.
    expect(list(thread.body).join(' ')).not.toContain('carol');
  });

  it('F-365-AC8: "top" orders the comments by score, and the replies inside their parent too (#197)', async () => {
    const { alice, others, problemId } = await setup();
    const [bob, carol, dave] = others;
    const t1 = await post(alice, problemId, 't1');
    const t2 = await post(alice, problemId, 't2');
    const t3 = await post(alice, problemId, 't3');
    const t4 = await post(alice, problemId, 't4');
    const t5 = await post(alice, problemId, 't5');
    // t2 +2, t3 +1, t1 and t5 nothing, t4 -1.
    await vote(bob, t2.id, 1);
    await vote(carol, t2.id, 1);
    await vote(bob, t3.id, 1);
    await vote(dave, t4.id, -1);
    const ids = (r: { body: { comments: { id: string }[] } }) => r.body.comments.map((c) => c.id);

    const base = `/problems/${problemId}/comments`;
    // Ties: the newer first.
    expect(ids(await api('GET', `${base}?sort=top`))).toEqual([t2.id, t3.id, t5.id, t1.id, t4.id]);
    // Paged by offset, without repeats.
    const first = await api('GET', `${base}?sort=top&limit=2`);
    expect(ids(first)).toEqual([t2.id, t3.id]);
    const second = await api('GET', `${base}?sort=top&limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    expect(ids(second)).toEqual([t5.id, t1.id]);

    // Replies under t2: r3 +2, r1 +1, r4 -1, r0 and r2 nothing.
    const r = [];
    for (let i = 0; i < 5; i++) r.push(await post(alice, problemId, `r${i}`, t2.id));
    await vote(bob, r[3].id, 1);
    await vote(carol, r[3].id, 1);
    await vote(bob, r[1].id, 1);
    await vote(dave, r[4].id, -1);
    // And one under the best reply, which a preview of that reply shows.
    const deep = await post(alice, problemId, 'deep', r[3].id);

    const top = await api('GET', `${base}?sort=top&limit=1`);
    expect(ids(top)).toEqual([t2.id]);
    // The preview is the first three replies in that order, not the oldest three.
    const body = (c: { body: string }) => c.body;
    expect(top.body.replies.map(body).sort()).toEqual(['deep', 'r1', 'r2', 'r3']);
    expect(top.body.replies.find((c: { id: string }) => c.id === deep.id).parentId).toBe(r[3].id);
    // `more replies` continues in it.
    const rest = await api('GET', `/comments/${t2.id}/replies?sort=top&after=${r[2].id}`);
    expect(rest.body.replies.map(body)).toEqual(['r0', 'r4']);
    const firstPage = await api('GET', `/comments/${t2.id}/replies?sort=top&limit=3`);
    expect(firstPage.body.replies.slice(0, 3).map(body)).toEqual(['r3', 'r1', 'r2']);
    // A reply that has left the list is still a place to continue from.
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    await api('DELETE', `/admin/comments/${r[2].id}`, { token: admin.token, body: { reason: 'spam' } });
    const afterGone = await api('GET', `/comments/${t2.id}/replies?sort=top&after=${r[2].id}`);
    expect(afterGone.body.replies.map(body)).toEqual(['r0', 'r4']);
  });

  it('F-365-AC9: every sort orders the replies inside their parent; without a sort `replies` is oldest first, as it was', async () => {
    const { alice, problemId } = await setup();
    const top = await post(alice, problemId, 'top');
    const r = [];
    for (let i = 0; i < 5; i++) r.push(await post(alice, problemId, `r${i}`, top.id));
    const body = (c: { body: string }) => c.body;
    // Which three the preview holds: the list is flat and the page orders each parent's replies, so only the set shows.
    const previewOf = async (sort: string) =>
      (await api('GET', `/problems/${problemId}/comments?sort=${sort}`)).body.replies.map(body).sort();

    // Newest first: the newest three, as the top level is newest first.
    expect(await previewOf('new')).toEqual(['r2', 'r3', 'r4']);
    expect(await previewOf('old')).toEqual(['r0', 'r1', 'r2']);
    expect((await api('GET', `/comments/${top.id}/replies`)).body.replies.map(body)).toEqual([
      'r0',
      'r1',
      'r2',
      'r3',
      'r4',
    ]);
    expect((await api('GET', `/comments/${top.id}/replies?sort=new&limit=2`)).body.replies.map(body)).toEqual([
      'r4',
      'r3',
    ]);
    expect((await api('GET', `/comments/${top.id}/replies?sort=new&after=${r[3].id}`)).body.replies.map(body)).toEqual([
      'r2',
      'r1',
      'r0',
    ]);
    // Most replies first: r2 has two.
    await post(alice, problemId, 'under r2 a', r[2].id);
    await post(alice, problemId, 'under r2 b', r[2].id);
    expect((await api('GET', `/comments/${top.id}/replies?sort=replies&limit=1`)).body.replies[0].body).toBe('r2');
    // Relevant: reactions count.
    const bob = await personWithToken('bob');
    await api('PUT', `/comments/${r[0].id}/reaction`, { token: bob.token, body: { emoji: '👍' } });
    await api('PUT', `/comments/${r[0].id}/reaction`, {
      token: (await personWithToken('carol')).token,
      body: { emoji: '👍' },
    });
    expect(
      (await api('GET', `/comments/${top.id}/replies?sort=relevant&limit=2`)).body.replies.slice(0, 2).map(body),
    ).toEqual(['r2', 'r0']);
    expect((await api('GET', `/comments/${top.id}/replies?sort=nope`)).status).toBe(400);
  });

  it('F-365-AC10: votes at the same moment all count: the score is the rows’ sum', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `voter${i}`);
    const { alice, others, problemId } = await setup(names);
    const c = await post(alice, problemId, 'Is it true?');
    // Eight accounts at once, half of them changing their mind at once too.
    await Promise.all(others.map((p) => vote(p, c.id, 1)));
    expect(await scores(c.id)).toEqual({ kept: 8, rows: 8 });
    const results = await Promise.all(others.map((p, i) => vote(p, c.id, i % 2 === 0 ? -1 : 0)));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(await scores(c.id)).toEqual({ kept: -4, rows: -4 });
    // One account twice at once: one vote.
    const twice = await Promise.all([vote(others[1], c.id, 1), vote(others[1], c.id, 1)]);
    expect(twice.map((r) => r.status)).toEqual([200, 200]);
    expect(await scores(c.id)).toEqual({ kept: -3, rows: -3 });
  });

  it('F-365-AC11: votes use the account’s rate limit, as comments do', async () => {
    const { alice, others, problemId } = await setup(['bob']);
    const [bob] = others;
    const c = await post(alice, problemId, 'Is it true?');
    const saved = { burst: process.env.API_RATE_LIMIT_BURST, perSecond: process.env.API_RATE_LIMIT_PER_SECOND };
    process.env.API_RATE_LIMIT_BURST = '3';
    process.env.API_RATE_LIMIT_PER_SECOND = '0.01';
    try {
      await db.execute(sql`delete from rate_limit_buckets`);
      expect((await vote(bob, c.id, 1)).status).toBe(200);
      expect((await vote(bob, c.id, -1)).status).toBe(200);
      expect((await vote(bob, c.id, 0)).status).toBe(200);
      const limited = await vote(bob, c.id, 1);
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('rate_limited');
      expect(await scores(c.id)).toEqual({ kept: 0, rows: 0 });
    } finally {
      for (const [name, value] of [
        ['API_RATE_LIMIT_BURST', saved.burst],
        ['API_RATE_LIMIT_PER_SECOND', saved.perSecond],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

/** Every string in a response, to look for what must not be there. */
function list(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(list);
  if (value && typeof value === 'object') return Object.values(value).flatMap(list);
  return [];
}
