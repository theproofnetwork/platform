/**
 * Issue #94: mail to the holders and followers of a problem when its markets
 * resolve, and none when a proof is merely submitted. Against a real
 * Postgres; verdicts are made up (`scripts/stand-in.ts`).
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { user } from '@/db/auth-schema';
import { accounts, follows, marketMailDeliveries, marketMailItems, marketMails, markets } from '@/db/schema';
import type { SubmissionLocator } from '@/lib/locators';
import { createAccount } from '@/server/accounts';
import { createMarket, resolve } from '@/server/engine';
import type { Db } from '@/server/ledger';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import {
  MARKET_MAIL_BACKOFF_MS,
  MARKET_MAIL_BATCH,
  MARKET_MAIL_BUDGET,
  MARKET_MAIL_QUIET_MS,
  MARKET_MAIL_TRIES,
  queueResolutionMail,
  sendMarketMails,
} from '@/server/market-mails';
import { consume } from '@/server/ratelimit';
import { copySubmission, createSubmission } from '@/server/submissions';
import { unsubscribeToken } from '@/server/unsubscribe';
import { settleDue } from '@/server/verification/outcome';
import { decide } from '../../scripts/stand-in';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

const DAY_MS = 86_400_000;
const MINUTE = 60_000;

/** How far the sender's clock is ahead of now: `send(ms)` moves it on. */
let ahead = 0;
/** A run of the sender, after the quiet time of what was resolved before it, `advance` later than the last. */
const send = (advance = 0) => {
  ahead += advance;
  return sendMarketMails(db, new Date(Date.now() + MARKET_MAIL_QUIET_MS + 1_000 + ahead));
};

// Sending to an address in `failing` throws, as a provider's error would.
const failing = vi.hoisted(() => new Map<string, number>());
vi.mock('@/server/mail', async (original) => {
  const real = await original<typeof import('@/server/mail')>();
  return {
    ...real,
    sendMail: async (mail: Parameters<typeof real.sendMail>[0]) => {
      const left = failing.get(mail.to);
      if (left !== undefined && left > 0) {
        failing.set(mail.to, left - 1);
        throw new Error('resend: unavailable');
      }
      return real.sendMail(mail);
    },
  };
});

type Person = Awaited<ReturnType<typeof personWithToken>>;
let alice: Person; // made the market
let bob: Person; // holds YES
let carol: Person; // follows the problem
let dave: Person; // holds, and turned the mail off
let robot: Person; // a bot that holds
let erin: Person; // has nothing to do with it
let prover: Person; // submits, and holds too
let marketId: string;
let problemId: string;
let challengeId: string;
let verifierId: string;

async function buy(who: Person, market = marketId, outcome: 'yes' | 'no' = 'yes') {
  const res = await api('POST', `/markets/${market}/orders`, {
    token: who.token,
    body: { outcome, sharesMicro: '2000000', maxCostMicro: '100000000' },
  });
  expect(res.status).toBe(201);
}

beforeEach(async () => {
  await resetDatabase();
  clearDevOutbox();
  failing.clear();
  ahead = 0;
  [alice, bob, carol, dave, robot, erin, prover] = await Promise.all(
    ['alice', 'bob', 'carol', 'dave', 'robot', 'erin', 'prover'].map((n) => personWithToken(n)),
  );
  await db.update(accounts).set({ isBot: true }).where(eq(accounts.id, robot.account.id));
  const made = await makeMarket(alice.account.id, 'collatz', 'The Collatz conjecture');
  marketId = made.marketId;
  challengeId = made.challenge.id;
  verifierId = made.verifier.id;
  [{ problemId }] = await db.select({ problemId: markets.problemId }).from(markets).where(eq(markets.id, marketId));

  for (const who of [bob, dave, robot, prover]) await buy(who);
  expect((await api('PUT', `/problems/${problemId}/follow`, { token: carol.token })).status).toBe(200);
  const off = await api('PATCH', '/me', { token: dave.token, body: { marketMailOptIn: false } });
  expect(off.status).toBe(200);
  expect(off.body.marketMailOptIn).toBe(false);
}, 60_000);

afterAll(closePool);

let commit = 0;
const locator = (): SubmissionLocator => ({
  git: { repoUrl: 'https://github.com/example/solution', commit: String(++commit).padStart(40, '0') },
  params: { module: 'Solution' },
});
/** Copied now, as the minute's `finishSnapshots` would: a submission is stored being copied (issue #144). */
const submit = async (market = marketId) =>
  copySubmission(
    (await createSubmission({ marketId: market, accountId: prover.account.id, locator: locator() })).submission.id,
  );
const laterMarket = async () =>
  (
    await createMarket({
      challengeId,
      verifierId,
      creatorId: alice.account.id,
      dueAt: new Date(Date.now() + 60 * DAY_MS),
    })
  ).marketId;

const recipients = () => devOutbox().map((m) => m.to);
const mailTo = (who: string) => devOutbox().filter((m) => m.to === `${who}@example.org`);

describe('#94 who is mailed', () => {
  it('#94 a submitted proof mails nobody before its verdict', async () => {
    await submit();
    expect(await db.select().from(marketMails)).toEqual([]);
    expect(await send()).toBe(0);
    expect(devOutbox()).toEqual([]);
  });

  it('#94 a market resolving mails its holders and followers, never a bot, the opted-out or the uninvolved', async () => {
    await db.update(markets).set({ dueAt: new Date() }).where(eq(markets.id, marketId));
    expect(await settleDue(null, db)).toEqual([marketId]);
    expect(await send()).toBe(3);
    expect(recipients().sort()).toEqual(['bob@example.org', 'carol@example.org', 'prover@example.org']);
    const [mail] = mailTo('carol');
    expect(mail.subject).toMatch(/^“The Collatz conjecture” by \d+ \w{3} \d{4} resolved NO$/);
    expect(mail.text).toContain('http://test.local/problems/100');
    // Sent once only.
    expect(await send()).toBe(0);
  });

  it('#94 a pass resolving several markets of the problem is one mail per account', async () => {
    const later = await laterMarket();
    await buy(bob, later);
    await buy(erin, later, 'no');
    const s = await submit();
    await decide(db, s.id, { verdict: 'passed', reason: 'ok' });
    expect((await db.select().from(markets)).every((m) => m.status === 'resolved')).toBe(true);
    await send();
    // The holders as they were before resolving zeroed their positions, and the follower.
    expect(recipients().sort()).toEqual([
      'bob@example.org',
      'carol@example.org',
      'erin@example.org',
      'prover@example.org',
    ]);
    const [mail] = mailTo('bob');
    expect(mail.subject).toBe('2 markets on “The Collatz conjecture” resolved YES');
    expect(mail.text).toMatch(/by \d+ \w{3} \d{4}: YES\n {2}by \d+ \w{3} \d{4}: YES/);
  });

  it('#94 the setting turns back on through PATCH /me', async () => {
    const on = await api('PATCH', '/me', { token: dave.token, body: { marketMailOptIn: true } });
    expect(on.body.marketMailOptIn).toBe(true);
    expect((await api('GET', '/me', { token: dave.token })).body.marketMailOptIn).toBe(true);
    await resolve(marketId, 'no', null, db);
    await send();
    expect(recipients()).toContain('dave@example.org');
  });

  it('#94 nothing is sent before the commit, and nothing after a rollback', async () => {
    const rolledBack = db.transaction(async (tx) => {
      await resolve(marketId, 'no', null, tx as unknown as Db);
      // Another connection, as the sender is: it can't see what isn't committed.
      expect(await send()).toBe(0);
      throw new Error('roll back');
    });
    await expect(rolledBack).rejects.toThrow('roll back');
    expect(await db.select().from(marketMails)).toEqual([]);
    expect(await send()).toBe(0);
    expect(devOutbox()).toEqual([]);
  });
});

describe('#94 budget and caps', () => {
  it("#116-2 a mail over its recipient's budget waits for room and is never dropped; the others get theirs", async () => {
    const bucket = `market-mail:resolution:${bob.account.id}`;
    for (let i = 0; i < MARKET_MAIL_BUDGET.burst; i++) await consume(bucket, MARKET_MAIL_BUDGET);
    await resolve(marketId, 'no', null, db);
    expect(await send()).toBe(2);
    expect(recipients().sort()).toEqual(['carol@example.org', 'prover@example.org']);
    const [waiting] = await db
      .select()
      .from(marketMailDeliveries)
      .where(eq(marketMailDeliveries.accountId, bob.account.id));
    // Waiting, with no try counted, until the budget has room again (one mail every 72 minutes).
    expect(waiting).toMatchObject({ status: 'pending', tries: 0, claimedAt: null, budgeted: false });
    expect(waiting.nextTryAt.getTime()).toBeGreaterThan(Date.now() + 60 * MINUTE);
    expect(await send(30 * MINUTE)).toBe(0);
    // The budget refills (here by hand: its clock is the database's), and the mail goes.
    await db.execute(sql`update rate_limit_buckets set tokens = 1 where key = ${bucket}`);
    expect(await send(2 * 60 * MINUTE)).toBe(1);
    expect(mailTo('bob')).toHaveLength(1);
    // Its budget is per kind of mail: another kind's bucket is untouched.
    expect((await consume(`market-mail:other:${bob.account.id}`, MARKET_MAIL_BUDGET)).allowed).toBe(true);
  });

  it('#94 a market mails an account once, however often it is queued', async () => {
    await resolve(marketId, 'no', null, db);
    await queueResolutionMail(db, problemId, marketId, [bob.account.id]);
    expect(await db.select().from(marketMails)).toHaveLength(1);
    await send();
    await queueResolutionMail(db, problemId, marketId, [bob.account.id]);
    await send();
    expect(mailTo('bob')).toHaveLength(1);
  });

  it('#94 two senders at once mail nobody twice', async () => {
    await resolve(marketId, 'no', null, db);
    const counts = await Promise.all([send(), send(), send()]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(3);
    expect(recipients().sort()).toEqual(['bob@example.org', 'carol@example.org', 'prover@example.org']);
  });
});

describe('#116-2 one mail per account and problem a day, unless a proof passed', () => {
  const quickMarket = async () => {
    const id = await laterMarket();
    await buy(bob, id);
    return id;
  };

  it('#116-2 markets resolving within a day of the last mail wait, and go together in one', async () => {
    const [second, third] = [await quickMarket(), await quickMarket()];
    await resolve(marketId, 'no', null, db);
    await send();
    expect(mailTo('bob')).toHaveLength(1);
    await resolve(second, 'no', null, db);
    await send(MINUTE);
    await resolve(third, 'no', null, db);
    await send(60 * MINUTE);
    expect(mailTo('bob')).toHaveLength(1);
    expect(mailTo('carol')).toHaveLength(1);
    await send(DAY_MS);
    const [, later] = mailTo('bob');
    expect(later.subject).toBe('2 markets on “The Collatz conjecture” resolved NO');
    expect(mailTo('carol')).toHaveLength(2);
    expect(await send(DAY_MS)).toBe(0);
  });

  it('#116-2 a market resolving YES by a proof is mailed at once, also within the day', async () => {
    const second = await quickMarket();
    await resolve(marketId, 'no', null, db);
    await send();
    const s = await submit(second);
    await resolve(second, 'yes', s.id, db);
    await send(MINUTE);
    const [, yes] = mailTo('bob');
    expect(yes.subject).toMatch(/resolved YES$/);
    expect(mailTo('carol')).toHaveLength(2);
  });

  it("#116-2 markets opened to use up a follower's budget cost it one mail, and the YES still comes at once", async () => {
    // Another account opens markets on the problem, each due seconds ahead, and gets its collateral back.
    const real = await laterMarket();
    const spam = [];
    for (let i = 0; i < MARKET_MAIL_BUDGET.burst + 2; i++) {
      const id = await laterMarket();
      spam.push(id);
      await resolve(id, 'no', null, db);
      await send(MINUTE);
    }
    expect(mailTo('carol')).toHaveLength(1);
    const s = await submit(real);
    await resolve(real, 'yes', s.id, db);
    await send(MINUTE);
    // The YES takes along what was waiting, and says so in the subject.
    const carols = mailTo('carol');
    expect(carols).toHaveLength(2);
    expect(carols[1].subject).toBe(
      `${spam.length} markets on “The Collatz conjecture” resolved: 1 YES, ${spam.length - 1} NO`,
    );
    await send(DAY_MS);
    expect(mailTo('carol')).toHaveLength(2);
    // Two mails' worth of the budget.
    const [bucket] = (
      await db.execute<{ tokens: number }>(
        sql`select tokens from rate_limit_buckets where key = ${`market-mail:resolution:${carol.account.id}`}`,
      )
    ).rows;
    expect(bucket.tokens).toBeGreaterThan(MARKET_MAIL_BUDGET.burst - 2.1);
  });

  it('#116-small markets one pass resolves go in one mail, even if a sender runs between them', async () => {
    const second = await quickMarket();
    const s = await submit();
    await resolve(marketId, 'yes', s.id, db);
    // A sender right after the first resolution: the problem isn't quiet yet, so nothing is grouped.
    expect(await sendMarketMails(db, new Date())).toBe(0);
    expect(await db.select().from(marketMailItems)).toEqual([]);
    await resolve(second, 'yes', s.id, db);
    await send();
    expect(mailTo('bob')).toHaveLength(1);
    expect(mailTo('bob')[0].subject).toBe('2 markets on “The Collatz conjecture” resolved YES');
  });

  it("#116-small a mail with many recipients does not hold up another problem's", async () => {
    for (let i = 0; i < 2 * MARKET_MAIL_BATCH; i++) await follower(i);
    await resolve(marketId, 'no', null, db);
    await send();
    const other = await makeMarket(alice.account.id, 'goldbach', 'Goldbach');
    await buy(erin, other.marketId);
    clearDevOutbox();
    await resolve(other.marketId, 'no', null, db);
    // Erin's mail goes in the next run, ahead of the first problem's remaining followers.
    await send();
    expect(recipients()).toContain('erin@example.org');
  });
});

describe('#94 recipients are filtered as for mentions', () => {
  it('#94 a banned account and an unconfirmed address get nothing', async () => {
    await db.update(accounts).set({ bannedAt: new Date(), banReason: 'spam' }).where(eq(accounts.id, bob.account.id));
    const unconfirmed = await personWithToken('frank');
    expect((await api('PUT', `/problems/${problemId}/follow`, { token: unconfirmed.token })).status).toBe(200);
    await db.update(user).set({ emailVerified: false }).where(eq(user.email, 'frank@example.org'));
    await resolve(marketId, 'no', null, db);
    await send();
    expect(recipients().sort()).toEqual(['carol@example.org', 'prover@example.org']);
  });

  it('#94 an account banned after the mail was grouped is skipped', async () => {
    failing.set('bob@example.org', 1);
    await resolve(marketId, 'no', null, db);
    await send(); // grouped; bob's send fails and waits for its retry
    await db.update(accounts).set({ bannedAt: new Date(), banReason: 'spam' }).where(eq(accounts.id, bob.account.id));
    await send(MARKET_MAIL_BACKOFF_MS[0]);
    expect(mailTo('bob')).toEqual([]);
    const [bobs] = await db
      .select()
      .from(marketMailDeliveries)
      .where(eq(marketMailDeliveries.accountId, bob.account.id));
    expect(bobs.status).toBe('skipped');
  });
});

/** A follower with a confirmed address, made straight in the database. */
async function follower(i: number) {
  const id = randomUUID();
  const email = `follower-${i}@example.org`;
  await db.insert(user).values({ id, name: `follower ${i}`, email, emailVerified: true });
  const account = await createAccount({ handle: `follower-${i}`, displayName: `follower ${i}`, userId: id }, db);
  await db.insert(follows).values({ accountId: account.id, problemId });
  return email;
}

describe('#94 sending in batches, and failures', () => {
  it('#94 sends at most a batch per run and goes on from there on the next', async () => {
    for (let i = 0; i < MARKET_MAIL_BATCH + 10; i++) await follower(i);
    await resolve(marketId, 'no', null, db);
    // The follower carol, bob and the prover, and the 60 above.
    expect(await send()).toBe(MARKET_MAIL_BATCH);
    expect(await send()).toBe(13);
    expect(await send()).toBe(0);
    expect(new Set(recipients()).size).toBe(MARKET_MAIL_BATCH + 13);
  });

  it('#94 a failed send is tried again for that recipient only, and the others are mailed', async () => {
    failing.set('carol@example.org', 1);
    await resolve(marketId, 'no', null, db);
    expect(await send()).toBe(2);
    expect(recipients().sort()).toEqual(['bob@example.org', 'prover@example.org']);
    expect(await send(MARKET_MAIL_BACKOFF_MS[0])).toBe(1);
    expect(recipients().sort()).toEqual(['bob@example.org', 'carol@example.org', 'prover@example.org']);
  });

  const carolsDelivery = async () =>
    (await db.select().from(marketMailDeliveries).where(eq(marketMailDeliveries.accountId, carol.account.id)))[0];
  const carolsBudget = async () =>
    (
      await db.execute<{ tokens: number }>(
        sql`select tokens from rate_limit_buckets where key = ${`market-mail:resolution:${carol.account.id}`}`,
      )
    ).rows[0].tokens;

  it('#116-3 a failed send waits 1, 10 and 60 minutes before its retries, and takes budget once', async () => {
    // A provider outage of an hour: three tries fail, the fourth goes.
    failing.set('carol@example.org', 3);
    await resolve(marketId, 'no', null, db);
    await send();
    expect(await carolsDelivery()).toMatchObject({ status: 'pending', tries: 1, budgeted: true });
    for (const wait of MARKET_MAIL_BACKOFF_MS) {
      // Not before its time.
      expect(await send(wait - 5_000)).toBe(0);
      await send(5_000);
    }
    expect(mailTo('carol')).toHaveLength(1);
    expect(await carolsDelivery()).toMatchObject({ status: 'sent', tries: MARKET_MAIL_TRIES });
    // Four tries, one mail from the budget.
    expect(await carolsBudget()).toBeGreaterThan(MARKET_MAIL_BUDGET.burst - 1.1);
    expect(await carolsBudget()).toBeLessThan(MARKET_MAIL_BUDGET.burst - 0.9);
  });

  it(`#94 a recipient whose mail failed ${MARKET_MAIL_TRIES} times is given up on`, async () => {
    failing.set('carol@example.org', 99);
    await resolve(marketId, 'no', null, db);
    await send();
    for (const wait of MARKET_MAIL_BACKOFF_MS) await send(wait);
    await send(DAY_MS);
    expect(await carolsDelivery()).toMatchObject({ status: 'failed', tries: MARKET_MAIL_TRIES });
    expect(failing.get('carol@example.org')).toBe(99 - MARKET_MAIL_TRIES);
    expect(mailTo('bob')).toHaveLength(1);
  });

  it('#116-small a send whose success could not be recorded is not sent again at once, and a stale last try is given up', async () => {
    // The database refuses to mark carol's delivery sent, as if it went away just after the send.
    await db.execute(
      sql.raw(`
      create or replace function px_refuse_sent() returns trigger language plpgsql as $$
      begin
        if new.status = 'sent' and new.account_id = '${carol.account.id}' then raise exception 'database gone'; end if;
        return new;
      end $$;
      create trigger px_refuse_sent before update on market_mail_deliveries
        for each row execute function px_refuse_sent();`),
    );
    try {
      await resolve(marketId, 'no', null, db);
      expect(await send()).toBe(3);
      expect(mailTo('carol')).toHaveLength(1);
      // Not counted as a failed send: no retry a minute later, nor any time while its claim is fresh.
      expect(await send(MARKET_MAIL_BACKOFF_MS[0])).toBe(0);
      expect(await send(5 * MINUTE)).toBe(0);
      expect(mailTo('carol')).toHaveLength(1);
    } finally {
      await db.execute(sql`drop trigger if exists px_refuse_sent on market_mail_deliveries`);
      await db.execute(sql`drop function if exists px_refuse_sent()`);
    }
    // A claim on the last try that went stale is never claimed again: it is given up on.
    await db
      .update(marketMailDeliveries)
      .set({ tries: MARKET_MAIL_TRIES })
      .where(eq(marketMailDeliveries.accountId, carol.account.id));
    expect(await send(DAY_MS)).toBe(0);
    expect(mailTo('carol')).toHaveLength(1);
    expect(await carolsDelivery()).toMatchObject({ status: 'failed', tries: MARKET_MAIL_TRIES });
  });

  it('#94 a market held by 70,000 accounts is grouped without failing', async () => {
    const many = Array.from({ length: 70_000 }, () => randomUUID());
    await resolve(marketId, 'no', null, db);
    await db
      .update(marketMails)
      .set({ holders: [...many, bob.account.id] })
      .where(eq(marketMails.marketId, marketId));
    expect(await send()).toBe(2);
    expect(recipients().sort()).toEqual(['bob@example.org', 'carol@example.org']);
    expect(await db.select().from(marketMailDeliveries)).toHaveLength(2);
  });
});

describe('#94 unsubscribe link', () => {
  const tokenOf = (text: string) => {
    const link = /http:\/\/test\.local\/unsubscribe\?token=(\S+)/.exec(text);
    expect(link).not.toBeNull();
    return decodeURIComponent(link![1]);
  };

  it('#94 the link in each mail turns the mail off without signing in', async () => {
    const later = await laterMarket();
    await buy(bob, later);
    await resolve(marketId, 'no', null, db);
    await send();
    const [mail] = mailTo('bob');
    const token = tokenOf(mail.text);
    expect(mail.html).toContain(`/unsubscribe?token=${encodeURIComponent(token)}`);
    // A mail client's one-click unsubscribe (RFC 8058) posts to the API with the same token.
    expect(mail.headers).toEqual({
      'List-Unsubscribe': `<http://test.local/api/v1/mail/unsubscribe?token=${encodeURIComponent(token)}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });

    const res = await api('POST', `/mail/unsubscribe?token=${encodeURIComponent(token)}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ marketMailOptIn: false });
    const me = await api('GET', '/me', { token: bob.token });
    expect(me.body.marketMailOptIn).toBe(false);
    // Only this mail: mentions are a setting of their own.
    expect(me.body.mentionMailOptIn).toBe(true);

    clearDevOutbox();
    await resolve(later, 'no', null, db);
    // A day later, since carol was mailed about the problem today.
    await send(DAY_MS);
    expect(recipients()).toEqual(['carol@example.org']);
  });

  it('#94 a forged or altered token is refused and changes nothing', async () => {
    const bobs = await unsubscribeToken(bob.account.id);
    const carols = await unsubscribeToken(carol.account.id);
    const sig = (t: string) => t.slice(t.indexOf('.') + 1);
    const forged = [
      `${carol.account.id}.${sig(bobs)}`, // someone else's signature
      `${bob.account.id}.${sig(bobs).slice(0, -1)}${sig(bobs).endsWith('A') ? 'B' : 'A'}`, // one character changed
      `${bob.account.id}.`, // no signature
      bob.account.id, // no signature at all
      `${bob.account.id.toUpperCase()}.${sig(bobs)}`, // another spelling of the id
      'not-a-token',
    ];
    for (const token of forged) {
      const res = await api('POST', `/mail/unsubscribe?token=${encodeURIComponent(token)}`);
      expect(res.status, token).toBe(400);
      expect(res.body.error.code).toBe('invalid_code');
    }
    expect((await api('POST', '/mail/unsubscribe')).status).toBe(400);
    expect((await api('GET', `/mail/unsubscribe?token=${encodeURIComponent(bobs)}`)).status).toBe(405);
    for (const who of [bob, carol]) {
      expect((await api('GET', '/me', { token: who.token })).body.marketMailOptIn).toBe(true);
    }
    expect(carols).not.toBe(bobs);
  });
});
