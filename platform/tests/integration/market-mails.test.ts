/**
 * Issue #94: mail to the holders and followers of a problem when a proof is
 * submitted on it or its markets resolve. Against a real Postgres; verdicts
 * are made up (`scripts/stand-in.ts`).
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, marketMails, markets, submissions } from '@/db/schema';
import type { SubmissionLocator } from '@/lib/locators';
import { createMarket, resolve } from '@/server/engine';
import type { Db } from '@/server/ledger';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { MARKET_MAIL_BUDGET, sendMarketMails } from '@/server/market-mails';
import { consume } from '@/server/ratelimit';
import { createSubmission } from '@/server/submissions';
import { unsubscribeToken } from '@/server/unsubscribe';
import { settleDue } from '@/server/verification/outcome';
import { decide } from '../../scripts/stand-in';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

const DAY_MS = 86_400_000;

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
const submit = async (market = marketId) =>
  (await createSubmission({ marketId: market, accountId: prover.account.id, locator: locator() })).submission;

const recipients = () => devOutbox().map((m) => m.to);
const mailTo = (who: string) => devOutbox().filter((m) => m.to === `${who}@example.org`);

describe('#94 who is mailed when a proof is submitted', () => {
  it('#94 mails holders and followers, never the submitter, a bot, the opted-out or the uninvolved', async () => {
    await submit();
    expect(await sendMarketMails(db)).toBe(2);
    expect(recipients().sort()).toEqual(['bob@example.org', 'carol@example.org']);
    const [mail] = mailTo('bob');
    expect(mail.subject).toBe('A proof was submitted on “The Collatz conjecture”');
    expect(mail.text).toContain('prover (@prover) submitted a proof of P100');
    expect(mail.text).toContain('http://test.local/submissions/');
    // Sent once only.
    expect(await sendMarketMails(db)).toBe(0);
  });

  it('#94 sends one mail to an account however many markets of the problem it holds', async () => {
    const later = await createMarket({
      challengeId,
      verifierId,
      creatorId: alice.account.id,
      dueAt: new Date(Date.now() + 60 * DAY_MS),
    });
    await buy(bob, later.marketId, 'no');
    await submit();
    await sendMarketMails(db);
    expect(mailTo('bob')).toHaveLength(1);
  });

  it('#94 the mail button on the account page turns it back on', async () => {
    const on = await api('PATCH', '/me', { token: dave.token, body: { marketMailOptIn: true } });
    expect(on.body.marketMailOptIn).toBe(true);
    expect((await api('GET', '/me', { token: dave.token })).body.marketMailOptIn).toBe(true);
    await submit();
    await sendMarketMails(db);
    expect(recipients()).toContain('dave@example.org');
  });
});

describe('#94 who is mailed when markets resolve', () => {
  it('#94 a pass resolving several markets of the problem is one mail per account', async () => {
    const later = await createMarket({
      challengeId,
      verifierId,
      creatorId: alice.account.id,
      dueAt: new Date(Date.now() + 60 * DAY_MS),
    });
    await buy(bob, later.marketId);
    await buy(erin, later.marketId, 'no');
    const s = await submit();
    await sendMarketMails(db);
    clearDevOutbox();

    await decide(db, s.id, { verdict: 'passed', reason: 'ok' });
    expect((await db.select().from(markets)).every((m) => m.status === 'resolved')).toBe(true);
    await sendMarketMails(db);
    // The holders as they were before resolving zeroed their positions, and the follower. The prover
    // holds too: the resolution is not "about their own submission".
    expect(recipients().sort()).toEqual([
      'bob@example.org',
      'carol@example.org',
      'erin@example.org',
      'prover@example.org',
    ]);
    const [mail] = mailTo('bob');
    expect(mail.subject).toBe('2 markets on “The Collatz conjecture” resolved');
    expect(mail.text).toMatch(/by \d+ \w{3} \d{4}: YES\n {2}by \d+ \w{3} \d{4}: YES/);
  });

  it('#94 a market resolving NO at its due date is mailed to its holders and followers', async () => {
    await db.update(markets).set({ dueAt: new Date() }).where(eq(markets.id, marketId));
    expect(await settleDue(null, db)).toEqual([marketId]);
    await sendMarketMails(db);
    expect(recipients().sort()).toEqual(['bob@example.org', 'carol@example.org', 'prover@example.org']);
    expect(mailTo('carol')[0].subject).toMatch(/^“The Collatz conjecture” by \d+ \w{3} \d{4} resolved NO$/);
  });

  it('#94 nothing is sent before the commit, and nothing after a rollback', async () => {
    const rolledBack = db.transaction(async (tx) => {
      await resolve(marketId, 'no', null, tx as unknown as Db);
      // Another connection, as the sender is: it can't see what isn't committed.
      expect(await sendMarketMails(db)).toBe(0);
      throw new Error('roll back');
    });
    await expect(rolledBack).rejects.toThrow('roll back');
    expect(await db.select().from(marketMails)).toEqual([]);
    expect(await sendMarketMails(db)).toBe(0);
    expect(devOutbox()).toEqual([]);
  });

  it('#94 a submission refused while its repository is copied takes its mail with it', async () => {
    const s = await submit();
    // As createSubmission does when the copy is refused: it was never a submission.
    await db.delete(submissions).where(eq(submissions.id, s.id));
    expect(await db.select().from(marketMails)).toEqual([]);
  });
});

describe('#94 budget', () => {
  it('#94 nothing goes to an account over its daily budget; the others still get theirs', async () => {
    for (let i = 0; i < MARKET_MAIL_BUDGET.burst; i++) {
      await consume(`market-mail:${bob.account.id}`, MARKET_MAIL_BUDGET);
    }
    await submit();
    expect(await sendMarketMails(db)).toBe(1);
    expect(recipients()).toEqual(['carol@example.org']);
  });
});

describe('#94 unsubscribe link', () => {
  const tokenOf = (text: string) => {
    const link = /http:\/\/test\.local\/unsubscribe\?token=(\S+)/.exec(text);
    expect(link).not.toBeNull();
    return decodeURIComponent(link![1]);
  };

  it('#94 the link in each mail turns the mail off without signing in', async () => {
    await submit();
    await sendMarketMails(db);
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
    await submit();
    await sendMarketMails(db);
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
