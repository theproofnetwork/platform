import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts } from '@/db/schema';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { mailMentions, MENTION_MAIL_BUDGET } from '@/server/mentions';
import { postComment } from '@/server/comments';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
  clearDevOutbox();
}, 60_000);

afterAll(async () => {
  await closePool();
});

/** A market made by the person holding `token`, on a new challenge named after `title`, and its problem. */
async function openMarket(token: string, title = 'Two plus two') {
  const me = await api('GET', '/me', { token });
  const market = await makeMarket(me.body.id, title.toLowerCase().replace(/[^a-z0-9]+/g, '-'), title);
  const view = await api('GET', `/markets/${market.marketId}`);
  return {
    id: market.marketId,
    slug: market.slug,
    problemId: view.body.problem.id,
    problemNumber: view.body.problem.number as number,
    problemSlug: view.body.problem.slug,
  };
}

async function post(token: string, problemId: string, body: string, parentId?: string) {
  const res = await api('POST', `/problems/${problemId}/comments`, { token, body: { body, parentId } });
  expect(res.status).toBe(201);
  return res.body;
}

describe('comments', () => {
  it('show the author by handle, with their coarsened current stake', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const market = await openMarket(alice.token);

    const first = await post(bob.token, market.problemId, 'No position yet.');
    expect(first.author).toEqual({
      handle: 'bob',
      displayName: 'bob',
      url: 'http://test.local/u/bob',
      isBot: false,
      official: false,
      banned: false,
      isYou: true,
      stake: [],
    });

    const fill = await api('POST', `/markets/${market.id}/orders`, {
      token: bob.token,
      body: { outcome: 'yes', sharesMicro: '12345678', maxCostMicro: '100000000' },
    });
    expect(fill.status).toBe(201);

    const list = await api('GET', `/problems/${market.problemId}/comments`);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    const [c] = list.body.comments;
    expect(c.author.isYou).toBe(false);
    // 12.345678 shares, rounded down to two figures.
    expect(c.author.stake).toEqual([
      {
        marketId: market.id,
        market: expect.stringMatching(/^by \d+ \w{3} \d{4}$/),
        outcome: 'yes',
        sharesMicro: '12000000',
      },
    ]);
  });

  it('need the trade scope and a sane body', async () => {
    const alice = await personWithToken('alice');
    const reader = await personWithToken('reader', ['read']);
    const market = await openMarket(alice.token);

    expect((await api('POST', `/problems/${market.problemId}/comments`, { body: { body: 'hi' } })).status).toBe(401);
    expect(
      (await api('POST', `/problems/${market.problemId}/comments`, { token: reader.token, body: { body: 'hi' } }))
        .status,
    ).toBe(403);
    for (const body of ['', '   ', 'x'.repeat(2001)]) {
      const res = await api('POST', `/problems/${market.problemId}/comments`, { token: alice.token, body: { body } });
      expect(res.status).toBe(400);
    }
  });

  it('page newest first without repeats', async () => {
    const alice = await personWithToken('alice');
    const market = await openMarket(alice.token);
    for (let i = 0; i < 5; i++) await post(alice.token, market.problemId, `comment ${i}`);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await api(
        'GET',
        `/problems/${market.problemId}/comments?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(res.status).toBe(200);
      seen.push(...res.body.comments.map((c: { body: string }) => c.body));
      cursor = res.body.nextCursor;
    } while (cursor);
    expect(seen).toEqual(['comment 4', 'comment 3', 'comment 2', 'comment 1', 'comment 0']);
  });
});

describe('replies', () => {
  it('nest, preview three per comment, and page the rest without repeats', async () => {
    const alice = await personWithToken('alice');
    const market = await openMarket(alice.token);
    const top = await post(alice.token, market.problemId, 'top');
    const replies = [];
    for (let i = 0; i < 5; i++) replies.push(await post(alice.token, market.problemId, `reply ${i}`, top.id));
    const deep = await post(alice.token, market.problemId, 'reply to reply 0', replies[0].id);

    // Oldest first, asked for: since #365 (#197) the discussion's sort orders the replies too, and the default
    // sort is newest first, which previews the newest three.
    const list = await api('GET', `/problems/${market.problemId}/comments?sort=old`);
    expect(list.body.total).toBe(7);
    expect(list.body.comments.map((c: { id: string }) => c.id)).toEqual([top.id]);
    expect(list.body.comments[0].replyCount).toBe(5);
    const previewed = list.body.replies.map((c: { body: string }) => c.body);
    expect(previewed).toEqual(['reply 0', 'reply 1', 'reply 2', 'reply to reply 0']);
    expect(list.body.replies.find((c: { id: string }) => c.id === deep.id).parentId).toBe(replies[0].id);

    const rest = await api('GET', `/comments/${top.id}/replies?after=${replies[2].id}`);
    expect(rest.status).toBe(200);
    expect(rest.body.replies.map((c: { body: string }) => c.body)).toEqual(['reply 3', 'reply 4']);
  });

  it('refuse a parent on another problem', async () => {
    const alice = await personWithToken('alice');
    const one = await openMarket(alice.token, 'one');
    const two = await openMarket(alice.token, 'two');
    const top = await post(alice.token, one.problemId, 'top');
    const res = await api('POST', `/problems/${two.problemId}/comments`, {
      token: alice.token,
      body: { body: 'stray', parentId: top.id },
    });
    expect(res.status).toBe(404);
  });
});

describe('a linked comment', () => {
  it('I37: its thread has the comments it answers, root first, and a preview of its replies', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const market = await openMarket(alice.token);
    const root = await post(alice.token, market.problemId, 'root');
    const middle = await post(bob.token, market.problemId, 'middle', root.id);
    const linked = await post(alice.token, market.problemId, 'linked', middle.id);
    const answer = await post(bob.token, market.problemId, 'answer', linked.id);
    await post(alice.token, market.problemId, 'deeper', answer.id);
    await post(bob.token, market.problemId, 'sibling', root.id);

    const res = await api('GET', `/comments/${linked.id}/thread`, { token: bob.token });
    expect(res.status).toBe(200);
    expect(res.body.problemId).toBe(market.problemId);
    expect(res.body.ancestors.map((c: { body: string }) => c.body)).toEqual(['root', 'middle']);
    expect(res.body.comment).toMatchObject({ id: linked.id, url: `http://test.local/comments/${linked.id}` });
    // As the discussion shows it: with reactions and the author's stake, and who is viewing.
    expect(res.body.comment.author).toMatchObject({ handle: 'alice', isYou: false, stake: [] });
    expect(res.body.replies.map((c: { body: string }) => c.body)).toEqual(['answer', 'deeper']);

    const top = await api('GET', `/comments/${root.id}/thread`);
    expect(top.body.ancestors).toEqual([]);
    expect(top.body.replies.map((c: { body: string }) => c.body)).toEqual(['middle', 'linked', 'sibling']);

    expect((await api('GET', `/comments/${market.problemId}/thread`)).status).toBe(404);
    expect((await api('GET', '/comments/not-an-id/thread')).status).toBe(400);
  });

  it('I37: its API url and recorded links are unchanged', async () => {
    const alice = await personWithToken('alice');
    const one = await openMarket(alice.token, 'one');
    const two = await openMarket(alice.token, 'two');
    const c = await post(alice.token, one.problemId, 'on one');
    expect(c.url).toBe(`http://test.local/comments/${c.id}`);
    await post(alice.token, two.problemId, `see [this](${c.url})`);
    const linking = await api('GET', `/comments?linksTo=${one.problemId}`);
    expect(linking.body.items.map((x: { body: string }) => x.body)).toEqual([`see [this](${c.url})`]);
  });
});

describe('people only', () => {
  it('leave out agents’ comments (an agent’s account, or sent with an API key) and their threads, and count what is left', async () => {
    const alice = await personWithToken('alice');
    const robot = await personWithToken('robot');
    await db.update(accounts).set({ isBot: true }).where(eq(accounts.id, robot.account.id));
    const market = await openMarket(alice.token);
    // Alice in her browser: a session, not an API key.
    const web = async (body: string, parentId?: string) =>
      postComment({ problemId: market.problemId, accountId: alice.account.id, body, parentId, via: 'web' });

    const human = await web('a person');
    const botReply = await post(robot.token, market.problemId, 'a bot reply', human.id);
    await web('a person under a bot', botReply.id);
    const humanReply = await web('a person reply', human.id);
    await post(robot.token, market.problemId, 'a bot');
    // Alice's agent, with her API key: an agent's comment on a person's account (#262).
    const viaApi = await post(alice.token, market.problemId, 'her agent');
    expect(viaApi.agent).toBe(true);

    const all = await api('GET', `/problems/${market.problemId}/comments`);
    expect(all.body.total).toBe(6);
    expect(all.body.comments).toHaveLength(3);
    const agentOf = Object.fromEntries(
      [...all.body.comments, ...all.body.replies].map((c: { body: string; agent: boolean }) => [c.body, c.agent]),
    );
    expect(agentOf).toMatchObject({ 'a person': false, 'a bot': true, 'her agent': true, 'a bot reply': true });

    const people = await api('GET', `/problems/${market.problemId}/comments?humans=true`);
    expect(people.body.total).toBe(2);
    expect(people.body.comments.map((c: { body: string }) => c.body)).toEqual(['a person']);
    expect(people.body.comments[0].replyCount).toBe(1);
    expect(people.body.replies.map((c: { id: string }) => c.id)).toEqual([humanReply.id]);

    const replies = await api('GET', `/comments/${human.id}/replies?humans=true`);
    expect(replies.body.replies.map((c: { id: string }) => c.id)).toEqual([humanReply.id]);
    expect((await api('GET', `/comments/${viaApi.id}`)).body.agent).toBe(true);
  });
});

describe('mentions', () => {
  it('resolve handles that exist, never the author, and show in the inbox', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const market = await openMarket(alice.token);

    const c = await post(alice.token, market.problemId, 'cc @Bob and @alice and @nobody, `@bob` in code');
    expect(c.mentions).toEqual(['bob', 'alice']);

    const inbox = await api('GET', '/me/mentions', { token: bob.token });
    expect(inbox.status).toBe(200);
    expect(inbox.body.items).toHaveLength(1);
    expect(inbox.body.items[0]).toMatchObject({
      commentId: c.id,
      problem: { id: market.problemId, slug: market.problemSlug, title: 'Two plus two' },
      author: { handle: 'alice', isBot: false },
    });
    // Mentioning yourself is not a mention.
    expect((await api('GET', '/me/mentions', { token: alice.token })).body.items).toEqual([]);

    const later = await api('GET', `/me/mentions?since=${encodeURIComponent(inbox.body.items[0].createdAt)}`, {
      token: bob.token,
    });
    expect(later.body.items).toEqual([]);
    expect((await api('GET', '/me/mentions')).status).toBe(401);
  });

  it('mail the mentioned person, not a bot or anyone who opted out', async () => {
    const alice = await personWithToken('alice');
    await personWithToken('bob');
    const carol = await personWithToken('carol');
    const bot = await makeTrader('robot');
    await db.update(accounts).set({ isBot: true }).where(eq(accounts.id, bot.id));
    const market = await openMarket(alice.token);

    const off = await api('PATCH', '/me', { token: carol.token, body: { mentionMailOptIn: false } });
    expect(off.status).toBe(200);
    expect(off.body.mentionMailOptIn).toBe(false);

    const c = await post(alice.token, market.problemId, 'what do @bob, @carol and @robot think?');
    clearDevOutbox(); // the handler's own, unawaited send may or may not have run yet
    expect(await mailMentions(c.id)).toBe(1);
    const [mail] = devOutbox();
    expect(mail.to).toBe('bob@example.org');
    expect(mail.subject).toBe('alice mentioned you on “Two plus two”');
    expect(mail.text).toContain(`/problems/${market.problemNumber}`);
  });

  it('stop mailing at the budget per recipient', async () => {
    const alice = await personWithToken('alice');
    await personWithToken('bob');
    const market = await openMarket(alice.token);
    let sent = 0;
    for (let i = 0; i < MENTION_MAIL_BUDGET.burst + 2; i++) {
      const c = await post(alice.token, market.problemId, `@bob ${i}`);
      sent += await mailMentions(c.id);
    }
    // The handler's own sends share the bucket, so at most the burst goes out in all.
    expect(sent).toBeLessThanOrEqual(MENTION_MAIL_BUDGET.burst);
    expect(devOutbox().length).toBeLessThanOrEqual(MENTION_MAIL_BUDGET.burst);
  });
});

describe('reactions', () => {
  it('are one emoji per person, replaced by another, taken back, and shown with who gave them', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const reader = await personWithToken('reader', ['read']);
    const market = await openMarket(alice.token);
    const c = await post(alice.token, market.problemId, 'react to me');
    expect(c.reactions).toEqual([]);
    const at = `/comments/${c.id}/reaction`;

    expect((await api('PUT', at, { body: { emoji: '👍' } })).status).toBe(401);
    expect((await api('PUT', at, { token: reader.token, body: { emoji: '👍' } })).status).toBe(403);
    expect((await api('PUT', at, { token: bob.token, body: { emoji: '🍕' } })).status).toBe(400);
    expect(
      (
        await api('PUT', `/comments/00000000-0000-4000-8000-000000000000/reaction`, {
          token: bob.token,
          body: { emoji: '👍' },
        })
      ).status,
    ).toBe(404);

    await api('PUT', at, { token: alice.token, body: { emoji: '👍' } });
    const put = await api('PUT', at, { token: bob.token, body: { emoji: '👍' } });
    expect(put.status).toBe(200);
    expect(put.body).toEqual([{ emoji: '👍', count: 2, mine: true, handles: ['alice', 'bob'] }]);

    // Another emoji replaces bob's; the same again changes nothing.
    await api('PUT', at, { token: bob.token, body: { emoji: '😂' } });
    const again = await api('PUT', at, { token: bob.token, body: { emoji: '😂' } });
    expect(again.body).toEqual([
      { emoji: '👍', count: 1, mine: false, handles: ['alice'] },
      { emoji: '😂', count: 1, mine: true, handles: ['bob'] },
    ]);

    // The listing shows them, `mine` from the caller's side.
    const list = await api('GET', `/problems/${market.problemId}/comments`, { token: alice.token });
    expect(list.body.comments[0].reactions.map((r: { emoji: string; mine: boolean }) => [r.emoji, r.mine])).toEqual([
      ['👍', true],
      ['😂', false],
    ]);

    const del = await api('DELETE', at, { token: bob.token });
    expect(del.body).toEqual([{ emoji: '👍', count: 1, mine: false, handles: ['alice'] }]);
    expect((await api('DELETE', at, { token: bob.token })).status).toBe(200);
  });
});

describe('profiles', () => {
  it('show a trader’s public profile and comments, never the house’s accounts', async () => {
    const alice = await personWithToken('alice');
    const market = await openMarket(alice.token);
    await post(alice.token, market.problemId, 'first');
    const second = await post(alice.token, market.problemId, 'second, a 🚀 one');

    const profile = await api('GET', '/accounts/alice');
    expect(profile.status).toBe(200);
    expect(profile.body).toMatchObject({ handle: 'alice', isBot: false, commentCount: 2, submissionCount: 0 });
    expect(profile.body).not.toHaveProperty('balanceMicro');

    const comments = await api('GET', '/accounts/alice/comments?limit=1');
    expect(comments.body.items).toEqual([
      expect.objectContaining({
        commentId: second.id,
        problem: {
          id: market.problemId,
          number: market.problemNumber,
          slug: market.problemSlug,
          title: 'Two plus two',
        },
      }),
    ]);
    expect(comments.body.nextCursor).not.toBeNull();

    expect((await api('GET', '/accounts/nobody')).status).toBe(404);
    expect((await api('GET', `/accounts/${encodeURIComponent(`market:${market.slug}`)}`)).status).toBe(404);
  });

  it('take a reaction from the wider set', async () => {
    const alice = await personWithToken('alice');
    const market = await openMarket(alice.token);
    const c = await post(alice.token, market.problemId, 'QED');
    const res = await api('PUT', `/comments/${c.id}/reaction`, { token: alice.token, body: { emoji: '🧮' } });
    expect(res.status).toBe(200);
    expect(res.body[0].emoji).toBe('🧮');
  });
});

describe('the discussion’s Relevant order and search (issue #77)', () => {
  it('I77-AC7: Relevant ranks reactions and replies over recency; a search finds comments at any depth', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    const market = await openMarket(alice.token);
    const liked = await post(alice.token, market.problemId, 'An older comment people liked');
    const quiet = await post(bob.token, market.problemId, 'A newer comment nobody answered');
    for (const t of [bob.token, carol.token])
      expect((await api('PUT', `/comments/${liked.id}/reaction`, { token: t, body: { emoji: '👍' } })).status).toBe(
        200,
      );
    await post(carol.token, market.problemId, 'A reply with the word zeta in it', liked.id);

    const base = `/problems/${market.problemId}/comments`;
    const relevant = await api('GET', `${base}?sort=relevant`);
    expect(relevant.status).toBe(200);
    expect(relevant.body.comments.map((c: { id: string }) => c.id)).toEqual([liked.id, quiet.id]);
    const newest = await api('GET', `${base}?sort=new`);
    expect(newest.body.comments.map((c: { id: string }) => c.id)).toEqual([quiet.id, liked.id]);

    const found = await api('GET', `${base}?q=ZETA`);
    expect(found.status).toBe(200);
    expect(found.body.total).toBe(1);
    expect(found.body.comments[0].body).toContain('zeta');
    expect(found.body.replies).toEqual([]);
    // LIKE's wildcards are only text.
    expect((await api('GET', `${base}?q=%25`)).body.total).toBe(0);
  });
});
