import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts, problems } from '@/db/schema';
import { openMarkets } from '@/server/engine';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { mailMentions, MENTION_MAIL_BUDGET } from '@/server/mentions';
import { api, personWithToken } from './api-client';
import { closePool, db, makeTrader, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
  clearDevOutbox();
}, 60_000);

afterAll(async () => {
  await closePool();
});

async function openMarket(token: string, title = 'Two plus two') {
  const res = await api('POST', '/markets', {
    token,
    body: { problem: { title, statement: `theorem t : 2 + 2 = 4 -- ${title}` }, subsidyMicro: '100000000' },
  });
  expect(res.status).toBe(201);
  await db.update(problems).set({ status: 'valid' }).where(eq(problems.id, res.body.problem.id));
  await openMarkets(res.body.problem.id, db);
  return res.body as { id: string; slug: string };
}

async function post(token: string, marketId: string, body: string, parentId?: string) {
  const res = await api('POST', `/markets/${marketId}/comments`, { token, body: { body, parentId } });
  expect(res.status).toBe(201);
  return res.body;
}

describe('comments', () => {
  it('show the author by handle, with their coarsened current stake', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const market = await openMarket(alice.token);

    const first = await post(bob.token, market.id, 'No position yet.');
    expect(first.author).toEqual({ handle: 'bob', displayName: 'bob', isBot: false, isYou: true, stake: [] });

    const fill = await api('POST', `/markets/${market.id}/orders`, {
      token: bob.token,
      body: { outcome: 'yes', sharesMicro: '12345678', maxCostMicro: '100000000' },
    });
    expect(fill.status).toBe(201);

    const list = await api('GET', `/markets/${market.id}/comments`);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    const [c] = list.body.comments;
    expect(c.author.isYou).toBe(false);
    // 12.345678 shares, rounded down to two figures.
    expect(c.author.stake).toEqual([{ outcome: 'yes', sharesMicro: '12000000' }]);
  });

  it('need the trade scope and a sane body', async () => {
    const alice = await personWithToken('alice');
    const reader = await personWithToken('reader', ['read']);
    const market = await openMarket(alice.token);

    expect((await api('POST', `/markets/${market.id}/comments`, { body: { body: 'hi' } })).status).toBe(401);
    expect(
      (await api('POST', `/markets/${market.id}/comments`, { token: reader.token, body: { body: 'hi' } })).status,
    ).toBe(403);
    for (const body of ['', '   ', 'x'.repeat(2001)]) {
      const res = await api('POST', `/markets/${market.id}/comments`, { token: alice.token, body: { body } });
      expect(res.status).toBe(400);
    }
  });

  it('page newest first without repeats', async () => {
    const alice = await personWithToken('alice');
    const market = await openMarket(alice.token);
    for (let i = 0; i < 5; i++) await post(alice.token, market.id, `comment ${i}`);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await api(
        'GET',
        `/markets/${market.id}/comments?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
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
    const top = await post(alice.token, market.id, 'top');
    const replies = [];
    for (let i = 0; i < 5; i++) replies.push(await post(alice.token, market.id, `reply ${i}`, top.id));
    const deep = await post(alice.token, market.id, 'reply to reply 0', replies[0].id);

    const list = await api('GET', `/markets/${market.id}/comments`);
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

  it('refuse a parent on another market', async () => {
    const alice = await personWithToken('alice');
    const one = await openMarket(alice.token, 'one');
    const two = await openMarket(alice.token, 'two');
    const top = await post(alice.token, one.id, 'top');
    const res = await api('POST', `/markets/${two.id}/comments`, {
      token: alice.token,
      body: { body: 'stray', parentId: top.id },
    });
    expect(res.status).toBe(404);
  });
});

describe('mentions', () => {
  it('resolve handles that exist, never the author, and show in the inbox', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const market = await openMarket(alice.token);

    const c = await post(alice.token, market.id, 'cc @Bob and @alice and @nobody, `@bob` in code');
    expect(c.mentions).toEqual(['bob', 'alice']);

    const inbox = await api('GET', '/me/mentions', { token: bob.token });
    expect(inbox.status).toBe(200);
    expect(inbox.body.items).toHaveLength(1);
    expect(inbox.body.items[0]).toMatchObject({
      commentId: c.id,
      market: { id: market.id, slug: market.slug, title: 'Two plus two' },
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

    const c = await post(alice.token, market.id, 'what do @bob, @carol and @robot think?');
    clearDevOutbox(); // the handler's own, unawaited send may or may not have run yet
    expect(await mailMentions(c.id)).toBe(1);
    const [mail] = devOutbox();
    expect(mail.to).toBe('bob@example.org');
    expect(mail.subject).toBe('alice mentioned you on “Two plus two”');
    expect(mail.text).toContain(`/markets/${market.slug}`);
  });

  it('stop mailing at the budget per recipient', async () => {
    const alice = await personWithToken('alice');
    await personWithToken('bob');
    const market = await openMarket(alice.token);
    let sent = 0;
    for (let i = 0; i < MENTION_MAIL_BUDGET.burst + 2; i++) {
      const c = await post(alice.token, market.id, `@bob ${i}`);
      sent += await mailMentions(c.id);
    }
    // The handler's own sends share the bucket, so at most the burst goes out in all.
    expect(sent).toBeLessThanOrEqual(MENTION_MAIL_BUDGET.burst);
    expect(devOutbox().length).toBeLessThanOrEqual(MENTION_MAIL_BUDGET.burst);
  });
});
