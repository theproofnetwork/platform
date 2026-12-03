import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { comments, events } from '@/db/schema';
import { clearDevOutbox } from '@/server/mail';
import { GET as commentImage } from '@/app/comments/[id]/image/route';
import { postComment } from '@/server/comments';
import { mailMentions } from '@/server/mentions';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

/**
 * Issue #314 (and #193's "hide single comments"): an admin removes a comment
 * through the API, with a reason. A soft delete: the body is kept for the
 * record but never served; a removed comment with replies stays in its thread
 * as a stub, one without is left out, and it is gone from the feed, mentions
 * and its author's comments.
 */

beforeEach(async () => {
  await resetDatabase();
  clearDevOutbox();
}, 60_000);

afterAll(async () => {
  await closePool();
});

async function setup() {
  const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
  const alice = await personWithToken('alice');
  const bob = await personWithToken('bob');
  const market = await makeMarket(alice.account.id, 'two-plus-two', 'Two plus two');
  const view = await api('GET', `/markets/${market.marketId}`);
  return { admin, alice, bob, problemId: view.body.problem.id as string };
}

/** A comment as a person posts it from the site (`web`), so `humans=true` shows it. */
async function post(author: { account: { id: string } }, problemId: string, body: string, parentId?: string) {
  return postComment({ problemId, accountId: author.account.id, body, parentId, via: 'web' }, db);
}

const remove = (token: string, id: string, reason: unknown = 'Leaked a secret.') =>
  api('DELETE', `/admin/comments/${id}`, { token, body: { reason } });

describe('removing a comment (#314)', () => {
  it('F-314-AC1: an admin removes a comment through the API; anyone else gets 403', async () => {
    const { admin, alice, bob, problemId } = await setup();
    const c = await post(alice, problemId, 'My password is hunter2.');

    // Not its author, not another trader, not anyone signed out.
    expect((await remove(alice.token, c.id)).status).toBe(403);
    expect((await remove(bob.token, c.id)).status).toBe(403);
    expect((await api('DELETE', `/admin/comments/${c.id}`, { body: { reason: 'x' } })).status).toBe(401);
    // A reason is needed, and the comment must exist.
    expect((await remove(admin.token, c.id, '   ')).status).toBe(400);
    expect((await api('DELETE', `/admin/comments/${c.id}`, { token: admin.token })).status).toBe(400);
    expect((await remove(admin.token, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
    const [still] = await db.select().from(comments).where(eq(comments.id, c.id));
    expect(still.removedAt).toBeNull();

    const res = await remove(admin.token, c.id, '  A password in the open.  ');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      commentId: c.id,
      removedAt: expect.any(String),
      removedBy: 'admin',
      reason: 'A password in the open.',
    });
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
  });

  it('F-314-AC2: a removed comment leaves the discussion, its parent’s replies, the feed, mentions and its author’s comments; replies keep their thread under a stub', async () => {
    const { admin, alice, bob, problemId } = await setup();
    // A thread whose top is removed: its reply stays, under a stub.
    const top = await post(alice, problemId, 'Ping @bob: here is the secret sauce.');
    const answer = await post(bob, problemId, 'Thanks, noted.', top.id);
    await api('PUT', `/comments/${top.id}/reaction`, { token: bob.token, body: { emoji: '👍' } });
    // A comment without replies: gone.
    const leaf = await post(alice, problemId, 'Spam spam spam secret sauce');
    // A reply without replies, under a comment that stays: gone from its parent's replies.
    const kept = await post(bob, problemId, 'A fair question.');
    const badReply = await post(alice, problemId, 'Offensive secret sauce reply', kept.id);
    const goodReply = await post(bob, problemId, 'A good reply.', kept.id);

    for (const id of [top.id, leaf.id, badReply.id]) expect((await remove(admin.token, id)).status).toBe(200);

    // The problem's discussion.
    const list = await api('GET', `/problems/${problemId}/comments?sort=new`);
    expect(list.status).toBe(200);
    expect(list.body.comments.map((c: { id: string }) => c.id)).toEqual([kept.id, top.id]);
    const stub = list.body.comments[1];
    expect(stub).toMatchObject({ id: top.id, removed: true, body: '', mentions: [], reactions: [], replyCount: 1 });
    expect(stub.author.stake).toEqual([]);
    expect(list.body.comments[0]).toMatchObject({ removed: false, replyCount: 1 });
    expect(list.body.replies.map((c: { id: string }) => c.id).sort()).toEqual([answer.id, goodReply.id].sort());
    expect(list.body.total).toBe(3);
    expect(JSON.stringify(list.body)).not.toContain('secret sauce');
    // Under `humans` too.
    const humans = await api('GET', `/problems/${problemId}/comments?humans=true`);
    expect(humans.body.total).toBe(3);
    expect(humans.body.comments.map((c: { id: string }) => c.id).sort()).toEqual([kept.id, top.id].sort());
    // Search never finds a removed comment's text.
    const found = await api('GET', `/problems/${problemId}/comments?q=${encodeURIComponent('secret sauce')}`);
    expect(found.body.comments).toEqual([]);
    expect(found.body.total).toBe(0);

    // The replies of its parent.
    const replies = await api('GET', `/comments/${kept.id}/replies`);
    expect(replies.body.replies.map((c: { id: string }) => c.id)).toEqual([goodReply.id]);
    const underStub = await api('GET', `/comments/${top.id}/replies`);
    expect(underStub.body.replies.map((c: { id: string }) => c.id)).toEqual([answer.id]);

    // The feed, all of it and by author.
    const feed = await api('GET', '/comments');
    expect(feed.body.items.map((c: { id: string }) => c.id).sort()).toEqual([answer.id, kept.id, goodReply.id].sort());
    expect((await api('GET', '/comments?author=alice')).body.items).toEqual([]);

    // Mentions: bob was mentioned in the removed comment.
    expect((await api('GET', '/me/mentions', { token: bob.token })).body.items).toEqual([]);

    // The author's comments, and their count.
    expect((await api('GET', '/accounts/alice/comments')).body.items).toEqual([]);
    expect((await api('GET', '/accounts/alice')).body.commentCount).toBe(0);
    expect((await api('GET', '/accounts/bob')).body.commentCount).toBe(3);

    // Asked for by id, or opened from a reply's link, it is a stub.
    const one = await api('GET', `/comments/${top.id}`);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ id: top.id, removed: true, body: '' });
    const thread = await api('GET', `/comments/${answer.id}/thread`);
    expect(thread.body.ancestors).toHaveLength(1);
    expect(thread.body.ancestors[0]).toMatchObject({ id: top.id, removed: true, body: '' });
    expect(thread.body.comment).toMatchObject({ id: answer.id, removed: false, body: 'Thanks, noted.' });

    // Its link preview is gone too, also one drawn and cached before.
    const image = await commentImage(new Request(`http://test.local/comments/${top.id}/image`), {
      params: Promise.resolve({ id: top.id }),
    });
    expect(image.status).toBe(404);

    // The body is kept for the record.
    const [row] = await db.select().from(comments).where(eq(comments.id, top.id));
    expect(row.body).toBe('Ping @bob: here is the secret sauce.');
  });

  it('F-314-AC3: the removal is on record, with the admin and the reason, and logged under the admin', async () => {
    const { admin, alice, problemId } = await setup();
    const c = await post(alice, problemId, 'Off topic.');
    expect((await remove(admin.token, c.id, 'Off-topic advertising.')).status).toBe(200);

    const [row] = await db.select().from(comments).where(eq(comments.id, c.id));
    expect(row.removedAt).toBeInstanceOf(Date);
    expect(row.removedBy).toBe(admin.account.id);
    expect(row.removedReason).toBe('Off-topic advertising.');

    // The global log is written in the background, after the commit.
    const logged = async () =>
      db
        .select()
        .from(events)
        .where(and(eq(events.kind, 'comment.removed'), eq(events.accountId, admin.account.id)));
    for (let i = 0; i < 100 && (await logged()).length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(await logged()).toHaveLength(1);
  });

  it('F-314-AC4: a removed comment can’t be replied or reacted to, mails no mention, and a second removal changes nothing', async () => {
    const { admin, alice, bob, problemId } = await setup();
    const c = await post(alice, problemId, 'Hey @bob, look at this.');
    expect((await remove(admin.token, c.id, 'First reason.')).status).toBe(200);

    const reply = await api('POST', `/problems/${problemId}/comments`, {
      token: bob.token,
      body: { body: 'A reply.', parentId: c.id },
    });
    expect(reply.status).toBe(404);
    const reaction = await api('PUT', `/comments/${c.id}/reaction`, { token: bob.token, body: { emoji: '👍' } });
    expect(reaction.status).toBe(404);

    // A mention mail that had not gone out yet never does.
    expect(await mailMentions(c.id)).toBe(0);

    const again = await remove(admin.token, c.id, 'Second reason.');
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ removedBy: 'admin', reason: 'First reason.' });
    const [row] = await db.select().from(comments).where(eq(comments.id, c.id));
    expect(row.removedReason).toBe('First reason.');
  });
});
