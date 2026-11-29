import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { accounts, challenges, ledgerEntries, transfers } from '@/db/schema';
import { createAccount } from '@/server/accounts';
import { credit, reconcileBalances } from '@/server/ledger';
import { mintToken } from '@/server/tokens';
import { sendTransfer } from '@/server/transfers';
import { resolve, trade } from '@/server/engine';
import { TRANSFER_DAILY_MAX_MICRO, TRANSFER_MIN_MICRO } from '@/lib/transfer-limits';
import { api, personWithToken } from './api-client';
import {
  balanceOf,
  closePool,
  db,
  makeChallenge,
  makeMarket,
  makeTrader,
  resetDatabase,
  STARTING_MICRO,
  totalBalance,
} from './helpers';

/**
 * Issue #70: traders send each other play money through the ledger, as a
 * balanced pair of rows, so the total supply never moves. Decided on #97: any
 * trader can receive, only earned money can be sent (the balance less the
 * grants), and a transfer is at least 0.01. After the last review of #97: at
 * most 100 in any 24 hours, and the recipient search lists only public
 * profiles or an exact handle, without bans, from its own rate bucket.
 */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const $ = (units: number) => BigInt(units) * 1_000_000n;

let banks = 0;
/**
 * Money the account earned, standing in for market winnings: a balanced pair of
 * `settlement` rows from a house account made for it (whose grant is what it
 * pays out), so it is not a grant and the supply stays what was granted.
 */
async function earn(accountId: string, micro: bigint) {
  banks += 1;
  const bank = await createAccount({ handle: `bank-${banks}`, displayName: 'Bank', grantMicro: micro }, db);
  await db.update(accounts).set({ isHouse: true }).where(eq(accounts.id, bank.id));
  await db.transaction(async (tx) => {
    await credit(tx, bank.id, -micro, 'settlement');
    await credit(tx, accountId, micro, 'settlement');
  });
}

let profiles = 0;
/** A public profile for the account (`views.hasProfile`): it opened a challenge. */
async function giveProfile(accountId: string) {
  profiles += 1;
  const challenge = await makeChallenge(`opened-${profiles}`);
  await db.update(challenges).set({ createdBy: accountId }).where(eq(challenges.id, challenge.id));
}

/** Alice, who earned 100 and so can send up to that, and Bob, who has only his grant. */
async function pair() {
  const alice = await personWithToken('alice');
  const bob = await personWithToken('bob');
  await earn(alice.account.id, $(100));
  return { alice, bob, aliceStart: STARTING_MICRO + $(100), bobStart: STARTING_MICRO };
}

const send = (token: string, body: Record<string, unknown>, headers?: Record<string, string>) =>
  api('POST', '/me/transfers', { token, body, headers });

const sendableOf = async (token: string) => BigInt((await api('GET', '/me', { token })).body.sendableMicro);

describe('POST /me/transfers (issue #70)', () => {
  it('I70: moves the amount from the sender to the recipient as two transfer rows, and conserves the supply', async () => {
    const { alice, bob, aliceStart, bobStart } = await pair();
    const supply = await totalBalance();

    const sent = await send(alice.token, { to: 'bob', amountMicro: $(25).toString(), note: 'for the P101 pool' });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({
      direction: 'sent',
      counterparty: { handle: 'bob', displayName: 'bob', isBot: false },
      amountMicro: $(25).toString(),
      note: 'for the P101 pool',
      balanceAfterMicro: (aliceStart - $(25)).toString(),
      replayed: false,
    });
    expect(sent.headers.get('x-ratelimit-limit')).toBeTruthy();

    expect(await balanceOf(alice.account.id)).toBe(aliceStart - $(25));
    expect(await balanceOf(bob.account.id)).toBe(bobStart + $(25));
    expect(await totalBalance()).toBe(supply);
    expect(await reconcileBalances(db)).toEqual([]);

    const rows = await db.select().from(ledgerEntries).where(eq(ledgerEntries.transferId, sent.body.id));
    expect(rows.map((r) => [r.accountId, r.deltaMicro, r.reason]).sort()).toEqual(
      [
        [alice.account.id, -$(25), 'transfer'],
        [bob.account.id, $(25), 'transfer'],
      ].sort(),
    );
  });

  it('I70: lists a transfer as sent for the sender and received for the recipient, to them only', async () => {
    const { alice, bob } = await pair();
    const carol = await personWithToken('carol');
    await earn(bob.account.id, $(10));
    await send(alice.token, { to: 'bob', amountMicro: '1000000' });
    await send(bob.token, { to: 'carol', amountMicro: '2000000', note: 'loan' });

    const ofBob = await api('GET', '/me/transfers', { token: bob.token });
    expect(ofBob.status).toBe(200);
    expect(
      ofBob.body.items.map((t: { direction: string; counterparty: { handle: string }; amountMicro: string }) => [
        t.direction,
        t.counterparty.handle,
        t.amountMicro,
      ]),
    ).toEqual([
      ['sent', 'carol', '2000000'],
      ['received', 'alice', '1000000'],
    ]);
    const ofAlice = (await api('GET', '/me/transfers', { token: alice.token })).body.items;
    expect(ofAlice).toHaveLength(1);
    expect(ofAlice[0]).toMatchObject({ direction: 'sent', counterparty: { handle: 'bob' } });
    const ofCarol = (await api('GET', '/me/transfers', { token: carol.token })).body.items;
    expect(ofCarol).toEqual([expect.objectContaining({ direction: 'received', note: 'loan' })]);

    const paged = await api('GET', '/me/transfers?limit=1', { token: bob.token });
    expect(paged.body.items).toHaveLength(1);
    const next = await api('GET', `/me/transfers?limit=1&cursor=${paged.body.nextCursor}`, { token: bob.token });
    expect(next.body.items[0].direction).toBe('received');
    expect(next.body.nextCursor).toBeNull();

    expect((await api('GET', '/me/transfers')).status).toBe(401);
  });

  it('I70: sends once per idempotency key, from the body or the header, and refuses the key for another transfer', async () => {
    const { alice, bob, bobStart } = await pair();
    const body = { to: 'bob', amountMicro: '3000000', idempotencyKey: 'k1' };
    expect((await send(alice.token, body)).status).toBe(201);
    const retry = await send(alice.token, body);
    expect([retry.status, retry.body.replayed]).toEqual([200, true]);
    expect(await balanceOf(bob.account.id)).toBe(bobStart + 3_000_000n);

    const other = await send(alice.token, { ...body, amountMicro: '4000000' });
    expect([other.status, other.body.error.code]).toEqual([422, 'idempotency_conflict']);

    const viaHeader = { to: 'bob', amountMicro: '1000000' };
    expect((await send(alice.token, viaHeader, { 'idempotency-key': 'k2' })).status).toBe(201);
    expect((await send(alice.token, viaHeader, { 'idempotency-key': 'k2' })).status).toBe(200);
    const differ = await send(alice.token, { ...viaHeader, idempotencyKey: 'k3' }, { 'idempotency-key': 'k4' });
    expect([differ.status, differ.body.error.code]).toEqual([400, 'validation_error']);

    expect(await balanceOf(bob.account.id)).toBe(bobStart + 4_000_000n);
    expect(await db.select().from(transfers)).toHaveLength(2);
  });

  it('I70: lets anyone with an account receive, profile or not, and refuses an unknown handle, a market maker and oneself', async () => {
    const { alice } = await pair();
    const dora = await personWithToken('dora'); // signed up, nothing public: no profile
    const maker = await makeMarket((await makeTrader('carol')).id, 'm');

    const toDora = await send(alice.token, { to: 'dora', amountMicro: '1000000' });
    expect(toDora.status).toBe(201);
    expect(await balanceOf(dora.account.id)).toBe(STARTING_MICRO + 1_000_000n);

    // An unknown handle and a house account answer alike, and say nothing about who signed up.
    for (const to of ['nobody', `market:${maker.slug}`]) {
      const r = await send(alice.token, { to, amountMicro: '1000000' });
      expect([to, r.status, r.body.error]).toEqual([to, 404, { code: 'not_found', message: `no trader @${to}` }]);
    }
    const self = await send(alice.token, { to: 'alice', amountMicro: '1000000' });
    expect([self.status, self.body.error.code]).toEqual([400, 'invalid_recipient']);
    expect(await db.select().from(transfers)).toHaveLength(1);
  });

  it('I70: refuses an amount of 0 or less, not a whole number of micro-units, or more than can be sent', async () => {
    const { alice, bob, aliceStart, bobStart } = await pair();
    for (const amountMicro of ['0', '-1000000', '1.5', 'ten', '9223372036854775808']) {
      const r = await send(alice.token, { to: 'bob', amountMicro });
      expect([amountMicro, r.status, r.body.error.code]).toEqual([amountMicro, 400, 'validation_error']);
    }
    const over = await send(alice.token, { to: 'bob', amountMicro: ($(100) + 1n).toString() });
    expect([over.status, over.body.error.code]).toEqual([409, 'exceeds_sendable']);
    expect(over.body.error.message).toMatch(/you can send up to 100\.00/);
    expect(over.body.error.details).toMatchObject({ sendableMicro: $(100).toString() });
    // All of what she earned is fine, and then nothing more: her grant stays.
    expect((await send(alice.token, { to: 'bob', amountMicro: $(100).toString() })).status).toBe(201);
    expect(await balanceOf(alice.account.id)).toBe(aliceStart - $(100));
    expect(await balanceOf(bob.account.id)).toBe(bobStart + $(100));
    const none = await send(alice.token, { to: 'bob', amountMicro: TRANSFER_MIN_MICRO.toString() });
    expect([none.status, none.body.error.code, none.body.error.details.sendableMicro]).toEqual([
      409,
      'exceeds_sendable',
      '0',
    ]);
  });

  it('I70: keeps a note to one plain line of at most 200 characters, and refuses unknown fields', async () => {
    const { alice } = await pair();
    const tidy = await send(alice.token, {
      to: 'bob',
      amountMicro: '10000',
      note: '  pay\nme‮back \t <b>soon</b>  ',
    });
    expect(tidy.body.note).toBe('pay me back <b>soon</b>');
    const blank = await send(alice.token, { to: 'bob', amountMicro: '10000', note: ' \n ' });
    expect(blank.body.note).toBeNull();
    const long = await send(alice.token, { to: 'bob', amountMicro: '10000', note: 'x'.repeat(201) });
    expect([long.status, long.body.error.code]).toEqual([400, 'validation_error']);
    expect((await send(alice.token, { to: 'bob', amountMicro: '10000', note: 'x'.repeat(200) })).status).toBe(201);
    const nul = await send(alice.token, { to: 'bob', amountMicro: '10000', note: 'a\u0000' });
    expect(nul.status).toBe(400);
    const extra = await send(alice.token, { to: 'bob', amountMicro: '10000', from: 'carol' });
    expect([extra.status, extra.body.error.code]).toEqual([400, 'validation_error']);
  });

  it('I70: needs the trade scope, and a credential', async () => {
    await pair();
    const reader = await personWithToken('reader', ['read']);
    const r = await send(reader.token, { to: 'bob', amountMicro: '10000' });
    expect([r.status, r.body.error.code]).toEqual([403, 'forbidden']);
    expect((await api('GET', '/me/transfers', { token: reader.token })).status).toBe(200);
    const anon = await api('POST', '/me/transfers', { body: { to: 'bob', amountMicro: '10000' } });
    expect(anon.status).toBe(401);
  });

  it('I70: lets agents’ accounts send and receive, as they trade, like anyone', async () => {
    const { alice } = await pair();
    const bot = await createAccount({ handle: 'robo', displayName: 'Robo', isBot: true }, db);
    const { token } = await mintToken({ account: bot, name: 'robo', scopes: ['read', 'trade'] });
    const toBot = await send(alice.token, { to: 'robo', amountMicro: '1000000' });
    expect(toBot.body.counterparty).toMatchObject({ handle: 'robo', isBot: true });
    // What it received is what it can pass on.
    expect((await send(token, { to: 'bob', amountMicro: '1000000' })).status).toBe(201);
  });

  it('I70: refuses a transfer under 0.01, so dust can’t flood a recipient (review of #97)', async () => {
    const { alice, bob, bobStart } = await pair();
    for (const amountMicro of ['1', '9999']) {
      const r = await send(alice.token, { to: 'bob', amountMicro });
      expect([amountMicro, r.status, r.body.error.code]).toEqual([amountMicro, 400, 'amount_too_small']);
      expect(r.body.error.details.minMicro).toBe(TRANSFER_MIN_MICRO.toString());
    }
    expect((await send(alice.token, { to: 'bob', amountMicro: TRANSFER_MIN_MICRO.toString() })).status).toBe(201);
    expect(await balanceOf(bob.account.id)).toBe(bobStart + TRANSFER_MIN_MICRO);
  });

  it('I70: is rate-limited like every other write', async () => {
    const { alice } = await pair();
    const saved = { burst: process.env.API_RATE_LIMIT_BURST, perSecond: process.env.API_RATE_LIMIT_PER_SECOND };
    process.env.API_RATE_LIMIT_BURST = '2';
    process.env.API_RATE_LIMIT_PER_SECOND = '0.01';
    try {
      await db.execute(sql`delete from rate_limit_buckets`);
      expect((await send(alice.token, { to: 'bob', amountMicro: '10000' })).status).toBe(201);
      expect((await send(alice.token, { to: 'bob', amountMicro: '10000' })).status).toBe(201);
      const limited = await send(alice.token, { to: 'bob', amountMicro: '10000' });
      expect([limited.status, limited.body.error.code]).toEqual([429, 'rate_limited']);
    } finally {
      for (const [name, value] of [
        ['API_RATE_LIMIT_BURST', saved.burst],
        ['API_RATE_LIMIT_PER_SECOND', saved.perSecond],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    expect(await db.select().from(transfers)).toHaveLength(2);
  });
});

describe('only earned money can be sent (decided on #97)', () => {
  it('I70: a fresh account, with only its grant, can send nothing', async () => {
    const fresh = await personWithToken('fresh');
    await personWithToken('bob');
    expect(await sendableOf(fresh.token)).toBe(0n);
    const r = await send(fresh.token, { to: 'bob', amountMicro: TRANSFER_MIN_MICRO.toString() });
    expect([r.status, r.body.error.code]).toEqual([409, 'exceeds_sendable']);
    expect(r.body.error.message).toMatch(/you can send up to 0\.00/);
    expect(await balanceOf(fresh.account.id)).toBe(STARTING_MICRO);
  });

  it('I70: after a profit from a market, can send up to the profit and no more', async () => {
    const winner = await personWithToken('winner');
    await personWithToken('bob');
    const market = await makeMarket((await makeTrader('creator')).id, 'won');
    const fill = await trade(winner.account.id, market.marketId, market.yes, $(50), 10n ** 12n, null, db);
    // While the shares are held, her cash is below her grant: nothing earned yet.
    expect(await sendableOf(winner.token)).toBe(0n);
    await resolve(market.marketId, 'yes', null, db);

    const profit = $(50) - fill.costMicro;
    expect(profit).toBeGreaterThan(TRANSFER_MIN_MICRO);
    expect(await sendableOf(winner.token)).toBe(profit);
    const over = await send(winner.token, { to: 'bob', amountMicro: (profit + 1n).toString() });
    expect([over.status, over.body.error.details.sendableMicro]).toEqual([409, profit.toString()]);
    expect((await send(winner.token, { to: 'bob', amountMicro: profit.toString() })).status).toBe(201);
    expect(await sendableOf(winner.token)).toBe(0n);
    expect(await balanceOf(winner.account.id)).toBe(STARTING_MICRO);
  });

  it('I70: money received in a transfer counts as earned for the recipient', async () => {
    const { alice, bob } = await pair();
    const carol = await personWithToken('carol');
    expect(await sendableOf(bob.token)).toBe(0n);
    await send(alice.token, { to: 'bob', amountMicro: $(5).toString() });
    expect(await sendableOf(bob.token)).toBe($(5));
    expect((await send(bob.token, { to: 'carol', amountMicro: $(5).toString() })).status).toBe(201);
    const more = await send(bob.token, { to: 'carol', amountMicro: TRANSFER_MIN_MICRO.toString() });
    expect([more.status, more.body.error.code]).toEqual([409, 'exceeds_sendable']);
    expect(await sendableOf(carol.token)).toBe($(5));
  });
});

describe('at most 100 in any 24 hours (review of #97, item 1)', () => {
  it('I70 (review of #97, item 1): an account sends at most 100 in any 24 hours, however much it earned', async () => {
    const { alice, bob } = await pair();
    await earn(alice.account.id, $(200)); // 300 earned
    expect(TRANSFER_DAILY_MAX_MICRO).toBe($(100));
    expect(await sendableOf(alice.token)).toBe($(100));

    expect((await send(alice.token, { to: 'bob', amountMicro: $(60).toString() })).status).toBe(201);
    expect(await sendableOf(alice.token)).toBe($(40));
    const over = await send(alice.token, { to: 'bob', amountMicro: ($(40) + 1n).toString() });
    expect([over.status, over.body.error.code]).toEqual([409, 'exceeds_sendable']);
    expect(over.body.error.message).toMatch(/you can send up to 40\.00.*at most 100\.00.*in any 24 hours/);
    expect(over.body.error.details).toMatchObject({
      sendableMicro: $(40).toString(),
      dailyMaxMicro: $(100).toString(),
      sentLastDayMicro: $(60).toString(),
    });
    expect((await send(alice.token, { to: 'bob', amountMicro: $(40).toString() })).status).toBe(201);
    const none = await send(alice.token, { to: 'bob', amountMicro: TRANSFER_MIN_MICRO.toString() });
    expect([none.status, none.body.error.details.sendableMicro]).toEqual([409, '0']);

    // A day later the window has moved on: the next 100 can go.
    await db.update(transfers).set({ createdAt: sql`clock_timestamp() - interval '24 hours 1 second'` });
    expect(await sendableOf(alice.token)).toBe($(100));
    expect((await send(alice.token, { to: 'bob', amountMicro: $(100).toString() })).status).toBe(201);
    // What bob got counts as earned, and his own cap applies when he sends it on.
    expect(await sendableOf(bob.token)).toBe($(100));
  });

  it('I70 (review of #97, item 1): a grant turned into earnings through trades moves on at most 100 a day', async () => {
    // Pooling through markets without resolving them (as the review did): in each, `pool` buys, a feeder buys
    // after it and moves the price, and `pool` sells. What `pool` made came from the feeders' grants and counts
    // as earned; the cap bounds how fast it reaches a third account.
    const pool = await personWithToken('pool');
    await personWithToken('third');
    const creator = await makeTrader('creator');
    for (const k of [1, 2]) {
      const feeder = await personWithToken(`feeder-${k}`);
      const market = await makeMarket(creator.id, `pooled-${k}`);
      await trade(pool.account.id, market.marketId, market.yes, $(400), 10n ** 12n, null, db);
      await trade(feeder.account.id, market.marketId, market.yes, $(900), 10n ** 12n, null, db);
      await trade(pool.account.id, market.marketId, market.yes, -$(400), 10n ** 12n, null, db);
    }
    const earned = (await balanceOf(pool.account.id)) - STARTING_MICRO;
    expect(earned).toBeGreaterThan($(100)); // more than a day's cap

    expect(await sendableOf(pool.token)).toBe($(100));
    expect((await send(pool.token, { to: 'third', amountMicro: $(100).toString() })).status).toBe(201);
    const more = await send(pool.token, { to: 'third', amountMicro: TRANSFER_MIN_MICRO.toString() });
    expect([more.status, more.body.error.code]).toEqual([409, 'exceeds_sendable']);
  });
});

describe('transfers and bans (issues #70 and #80)', () => {
  /** Banned by an admin, through the API, as on a profile page. */
  const banAs = async (handle: string) => {
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const r = await api('POST', `/accounts/${handle}/ban`, {
      token: admin.token,
      body: { reason: 'Spam in the comments.' },
    });
    expect(r.status).toBe(200);
  };

  it('I70: a banned account can’t send, through the API or past it, and keeps its money', async () => {
    const { alice, bob, aliceStart, bobStart } = await pair();
    await banAs('alice');

    const r = await send(alice.token, { to: 'bob', amountMicro: $(5).toString() });
    expect([r.status, r.body.error.code]).toEqual([403, 'account_banned']);
    // As a send that passed the API's check before the ban committed would: refused under the lock.
    await expect(
      sendTransfer({ fromAccountId: alice.account.id, to: 'bob', amountMicro: $(5) }, db),
    ).rejects.toMatchObject({ code: 'account_banned' });
    expect(await balanceOf(alice.account.id)).toBe(aliceStart);
    expect(await balanceOf(bob.account.id)).toBe(bobStart);
    expect(await db.select().from(transfers)).toEqual([]);
  });

  it('I70: a banned account can still receive, and lists what it received, but can’t send it on', async () => {
    const { alice, bob, bobStart } = await pair();
    await personWithToken('carol');
    await banAs('bob');
    // Still found by its handle, since it can still receive; whether it is banned, the search doesn't say.
    const found = await api('GET', '/accounts?q=bob', { token: alice.token });
    expect(found.body.items).toEqual([
      { handle: 'bob', displayName: 'bob', isBot: false, official: false, url: expect.any(String) },
    ]);

    expect((await send(alice.token, { to: 'bob', amountMicro: $(5).toString() })).status).toBe(201);
    expect(await balanceOf(bob.account.id)).toBe(bobStart + $(5));
    const listed = await api('GET', '/me/transfers', { token: bob.token });
    expect(listed.body.items).toEqual([
      expect.objectContaining({ direction: 'received', amountMicro: $(5).toString() }),
    ]);
    const onward = await send(bob.token, { to: 'carol', amountMicro: $(5).toString() });
    expect([onward.status, onward.body.error.code]).toEqual([403, 'account_banned']);
  });
});

describe('GET /accounts?q=, finding whom to send money to (issue #70)', () => {
  const find = (token: string | undefined, query: string) => api('GET', `/accounts?${query}`, { token });
  const handles = (r: { body: { items: { handle: string }[] } }) => r.body.items.map((i) => i.handle);

  it('I70: finds traders by the start of their handle or of a word of their name, with nothing private', async () => {
    const { alice, bob } = await pair();
    const ada = await createAccount({ handle: 'ada-l', displayName: 'Ada Lovelace' }, db);
    const boris = await createAccount({ handle: 'boris', displayName: 'Boris Bot', isBot: true }, db);
    for (const a of [bob.account, ada, boris]) await giveProfile(a.id);

    const byHandle = await find(alice.token, 'q=bo');
    expect(byHandle.status).toBe(200);
    expect(handles(byHandle)).toEqual(['bob', 'boris']);
    expect(byHandle.body.items[1]).toMatchObject({ displayName: 'Boris Bot', isBot: true });
    // A handle, a name, agent or official or not, and the profile link: never an email, an institution or a ban.
    expect(Object.keys(byHandle.body.items[0]).sort()).toEqual(['displayName', 'handle', 'isBot', 'official', 'url']);
    expect(handles(await find(alice.token, 'q=BOB'))).toEqual(['bob']);
    // A word of the name, not the middle of one.
    expect(handles(await find(alice.token, 'q=love'))).toEqual(['ada-l']);
    expect(handles(await find(alice.token, 'q=velace'))).toEqual([]);
    expect(byHandle.headers.get('x-ratelimit-limit')).toBeTruthy();
  });

  it('I70 (review of #97, item 2): lists only traders with a public profile, and anyone else by their exact handle only', async () => {
    const { alice, bob } = await pair();
    await giveProfile(bob.account.id);
    await personWithToken('bobby'); // signed up, nothing public: no profile
    await createAccount({ handle: 'dora', displayName: 'Dora Bobson' }, db); // no profile either
    expect(handles(await find(alice.token, 'q=bob'))).toEqual(['bob']);
    expect(handles(await find(alice.token, 'q=dor'))).toEqual([]);
    expect(handles(await find(alice.token, 'q=bobson'))).toEqual([]);
    // Typed out in full, the handle is found, profile or not: anyone can receive, and a send would tell as much.
    expect(handles(await find(alice.token, 'q=bobby'))).toEqual(['bobby']);
    expect(handles(await find(alice.token, 'q=DORA'))).toEqual(['dora']);
    // The exact handle comes first, then the profiles that start with it.
    await giveProfile((await createAccount({ handle: 'bobby-b', displayName: 'Bobby B' }, db)).id);
    expect(handles(await find(alice.token, 'q=bobby'))).toEqual(['bobby', 'bobby-b']);
  });

  it('I70 (review of #97, item 2): never lists a house account or a market maker, even by exact handle', async () => {
    const { alice } = await pair();
    const market = await makeMarket((await makeTrader('carol')).id, 'm');
    expect(handles(await find(alice.token, 'q=carol'))).toEqual(['carol']); // she opened the market: a profile
    expect(handles(await find(alice.token, 'q=market'))).toEqual([]);
    expect(handles(await find(alice.token, `q=${encodeURIComponent(`market:${market.slug}`)}`))).toEqual([]);
    expect(handles(await find(alice.token, 'q=maker'))).toEqual([]);
    expect(handles(await find(alice.token, 'q=bank-1'))).toEqual([]); // the house account `earn` paid alice from
  });

  it('I70 (review of #97, item 3): never shows a ban, for an account with a profile or without one', async () => {
    const { alice, bob } = await pair();
    await giveProfile(bob.account.id);
    await personWithToken('dora'); // no profile
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    for (const handle of ['bob', 'dora']) {
      const r = await api('POST', `/accounts/${handle}/ban`, { token: admin.token, body: { reason: 'Spam.' } });
      expect(r.status).toBe(200);
    }
    for (const q of ['bob', 'dora']) {
      const r = await find(alice.token, `q=${q}`);
      expect(r.body.items).toEqual([
        { handle: q, displayName: q, isBot: false, official: false, url: expect.any(String) },
      ]);
      expect(JSON.stringify(r.body)).not.toContain('banned');
    }
    // dora has no profile, so nothing else shows her either.
    expect((await api('GET', '/accounts/dora', { token: alice.token })).status).toBe(404);
  });

  it('I70 (review of #97, item 2): draws from its own, smaller bucket, so searching never uses up what a send needs', async () => {
    const { alice } = await pair();
    await giveProfile((await createAccount({ handle: 'zed', displayName: 'Zed' }, db)).id);
    const saved = {
      burst: process.env.API_SEARCH_RATE_LIMIT_BURST,
      perSecond: process.env.API_SEARCH_RATE_LIMIT_PER_SECOND,
    };
    process.env.API_SEARCH_RATE_LIMIT_BURST = '3';
    process.env.API_SEARCH_RATE_LIMIT_PER_SECOND = '0.01';
    try {
      await db.execute(sql`delete from rate_limit_buckets`);
      for (let i = 0; i < 3; i += 1) {
        const r = await find(alice.token, 'q=zed');
        expect([r.status, r.headers.get('x-ratelimit-limit')]).toEqual([200, '3']);
      }
      const limited = await find(alice.token, 'q=zed');
      expect([limited.status, limited.body.error.code]).toEqual([429, 'rate_limited']);
      // The account's own bucket is untouched: a send, and any other request, still go through.
      const sent = await send(alice.token, { to: 'zed', amountMicro: '10000' });
      expect(sent.status).toBe(201);
      expect(Number(sent.headers.get('x-ratelimit-remaining'))).toBe(Number(sent.headers.get('x-ratelimit-limit')) - 1);
      expect((await api('GET', '/me', { token: alice.token })).status).toBe(200);
    } finally {
      for (const [name, value] of [
        ['API_SEARCH_RATE_LIMIT_BURST', saved.burst],
        ['API_SEARCH_RATE_LIMIT_PER_SECOND', saved.perSecond],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    // By default the search's bucket is smaller than the account's.
    await db.execute(sql`delete from rate_limit_buckets`);
    const searched = await find(alice.token, 'q=zed');
    const other = await api('GET', '/me', { token: alice.token });
    expect(Number(searched.headers.get('x-ratelimit-limit'))).toBeLessThan(
      Number(other.headers.get('x-ratelimit-limit')),
    );
  });

  it('I70: is bounded: a short query, at most 10 results, wildcards taken literally, signed in only', async () => {
    const { alice } = await pair();
    for (let i = 0; i < 12; i += 1) {
      await giveProfile(
        (await createAccount({ handle: `twin-${String(i).padStart(2, '0')}`, displayName: `Twin ${i}` }, db)).id,
      );
    }
    expect(handles(await find(alice.token, 'q=twin'))).toHaveLength(8);
    expect(handles(await find(alice.token, 'q=twin&limit=10'))).toHaveLength(10);
    for (const query of ['q=twin&limit=11', 'q=', 'q=%20%20', `q=${'x'.repeat(31)}`, 'limit=5']) {
      const r = await find(alice.token, query);
      expect([query, r.status, r.body.error.code]).toEqual([query, 400, 'validation_error']);
    }
    // `%` and `_` would match anything in a LIKE pattern; here they match themselves.
    expect(handles(await find(alice.token, 'q=%25'))).toEqual([]);
    expect(handles(await find(alice.token, 'q=t_in'))).toEqual([]);
    expect((await find(undefined, 'q=twin')).status).toBe(401);
  });
});

describe('sendTransfer under concurrency (issue #70)', () => {
  it('I70: never spends more than can be sent, and conserves the supply, with sends racing both ways', async () => {
    const { alice, bob } = await pair();
    await earn(bob.account.id, $(10));
    const aliceStart = await balanceOf(alice.account.id);
    const bobStart = await balanceOf(bob.account.id);
    const supply = await totalBalance();
    const amount = $(30); // alice can send 100, plus what bob sends her meanwhile: three of five fit

    const results = await Promise.allSettled([
      ...Array.from({ length: 5 }, () =>
        sendTransfer({ fromAccountId: alice.account.id, to: 'bob', amountMicro: amount }, db),
      ),
      ...Array.from({ length: 5 }, () =>
        sendTransfer({ fromAccountId: bob.account.id, to: 'alice', amountMicro: 1_000_000n }, db),
      ),
    ]);
    const aliceSent = results.slice(0, 5).filter((r) => r.status === 'fulfilled').length;
    const failures = results.filter((r) => r.status === 'rejected');
    for (const f of failures) {
      expect((f as PromiseRejectedResult).reason).toMatchObject({ code: 'exceeds_sendable' });
    }
    expect(results.slice(5).every((r) => r.status === 'fulfilled')).toBe(true);
    expect(aliceSent).toBe(3);

    const aliceNow = await balanceOf(alice.account.id);
    expect(aliceNow).toBe(aliceStart - BigInt(aliceSent) * amount + 5_000_000n);
    expect(aliceNow).toBeGreaterThanOrEqual(STARTING_MICRO);
    expect(await balanceOf(bob.account.id)).toBe(bobStart + BigInt(aliceSent) * amount - 5_000_000n);
    expect(await totalBalance()).toBe(supply);
    expect(await reconcileBalances(db)).toEqual([]);
  });
});

describe('transfers during settlement (review of #97)', () => {
  it('I70: markets settle while their traders send each other money, and no settlement fails', async () => {
    const traders = await Promise.all(['t0', 't1', 't2', 't3', 't4', 't5'].map((h) => makeTrader(h)));
    for (const t of traders) await earn(t.id, $(1000));
    for (let round = 0; round < 4; round += 1) {
      // Every trader opens a market and buys YES in everyone else's: a settlement pays the winners and
      // then the creator, who holds nothing in it, so its locks are not in id order by themselves.
      const opened = [];
      for (const t of traders) opened.push({ creator: t, ...(await makeMarket(t.id, `settle-${round}-${t.handle}`)) });
      for (const m of opened) {
        for (const t of traders) {
          if (t.id !== m.creator.id) await trade(t.id, m.marketId, m.yes, 2_000_000n, 10n ** 12n, null, db);
        }
      }
      const supply = await totalBalance();

      // Senders keep sending, each between two traders the settlements are paying, until every market has settled.
      let settling = true;
      const sender = async (k: number) => {
        let sent = 0;
        for (let i = k; settling || sent < 3; i += 1) {
          const from = traders[i % traders.length];
          const to = traders[(i * 7 + k + 1) % traders.length];
          if (from.id === to.id) continue;
          await sendTransfer({ fromAccountId: from.id, to: to.handle, amountMicro: 10_000n }, db);
          sent += 1;
        }
      };
      const sending = Array.from({ length: 4 }, (_, k) => sender(k));
      const settled = await Promise.allSettled(opened.map((m) => resolve(m.marketId, 'yes', null, db)));
      settling = false;
      const sent = await Promise.allSettled(sending);

      const failed = [...settled, ...sent].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(failed.map((f) => String(f.reason?.cause?.code ?? f.reason?.code ?? f.reason))).toEqual([]);
      expect(settled.map((r) => (r as PromiseFulfilledResult<boolean>).value)).toEqual(opened.map(() => true));
      expect(await totalBalance()).toBe(supply);
    }
    expect(await reconcileBalances(db)).toEqual([]);
  }, 180_000);
});
