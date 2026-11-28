import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { ledgerEntries, transfers } from '@/db/schema';
import { createAccount } from '@/server/accounts';
import { reconcileBalances } from '@/server/ledger';
import { mintToken } from '@/server/tokens';
import { sendTransfer } from '@/server/transfers';
import { resolve, trade } from '@/server/engine';
import { TRANSFER_MIN_MICRO, TRANSFERS_PER_RECIPIENT_PER_DAY } from '@/lib/transfer-limits';
import { api, personWithToken } from './api-client';
import {
  balanceOf,
  closePool,
  db,
  makeMarket,
  makeTrader,
  resetDatabase,
  STARTING_MICRO,
  totalBalance,
} from './helpers';

/**
 * Issue #70: traders send each other play money through the ledger, as a
 * balanced pair of rows, so the total supply never moves.
 */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const $ = (units: number) => BigInt(units) * 1_000_000n;

let slugs = 0;
/** A public profile for the account: it opened a market (so its balance drops by the collateral). */
async function giveProfile(accountId: string) {
  slugs += 1;
  return makeMarket(accountId, `profile-${slugs}`);
}

/** Alice, who sends, and Bob, who has a profile and so can receive. */
async function pair() {
  const alice = await personWithToken('alice');
  const bob = await personWithToken('bob');
  const market = await giveProfile(bob.account.id);
  return { alice, bob, bobStart: STARTING_MICRO - market.collateralMicro };
}

const send = (token: string, body: Record<string, unknown>, headers?: Record<string, string>) =>
  api('POST', '/me/transfers', { token, body, headers });

describe('POST /me/transfers (issue #70)', () => {
  it('I70: moves the amount from the sender to the recipient as two transfer rows, and conserves the supply', async () => {
    const { alice, bob, bobStart } = await pair();
    const supply = await totalBalance();

    const sent = await send(alice.token, { to: 'bob', amountMicro: $(25).toString(), note: 'for the P101 pool' });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({
      direction: 'sent',
      counterparty: { handle: 'bob', displayName: 'bob', isBot: false },
      amountMicro: $(25).toString(),
      note: 'for the P101 pool',
      balanceAfterMicro: (STARTING_MICRO - $(25)).toString(),
      replayed: false,
    });
    expect(sent.headers.get('x-ratelimit-limit')).toBeTruthy();

    expect(await balanceOf(alice.account.id)).toBe(STARTING_MICRO - $(25));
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
    await giveProfile(carol.account.id);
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

  it('I70: refuses an unknown trader, one without a profile, a market maker and oneself, alike', async () => {
    const { alice } = await pair();
    await personWithToken('dora'); // signed up, but nothing public: no profile
    const market = await giveProfile(alice.account.id);

    for (const to of ['nobody', 'dora', `market:${market.slug}`]) {
      const r = await send(alice.token, { to, amountMicro: '1000000' });
      expect([to, r.status, r.body.error.code]).toEqual([to, 404, 'not_found']);
      expect(r.body.error.message).toBe(`no trader @${to}`);
    }
    const self = await send(alice.token, { to: 'alice', amountMicro: '1000000' });
    expect([self.status, self.body.error.code]).toEqual([400, 'invalid_recipient']);
    expect(await db.select().from(transfers)).toEqual([]);
  });

  it('I70: refuses an amount of 0 or less, past the balance, or not a whole number of micro-units', async () => {
    const { alice, bob, bobStart } = await pair();
    for (const amountMicro of ['0', '-1000000', '1.5', 'ten', '9223372036854775808']) {
      const r = await send(alice.token, { to: 'bob', amountMicro });
      expect([amountMicro, r.status, r.body.error.code]).toEqual([amountMicro, 400, 'validation_error']);
    }
    const broke = await send(alice.token, { to: 'bob', amountMicro: (STARTING_MICRO + 1n).toString() });
    expect([broke.status, broke.body.error.code]).toEqual([409, 'insufficient_balance']);
    // All of it is fine.
    expect((await send(alice.token, { to: 'bob', amountMicro: STARTING_MICRO.toString() })).status).toBe(201);
    expect(await balanceOf(alice.account.id)).toBe(0n);
    expect(await balanceOf(bob.account.id)).toBe(bobStart + STARTING_MICRO);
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
    await giveProfile(bot.id);
    const { token } = await mintToken({ account: bot, name: 'robo', scopes: ['read', 'trade'] });
    const toBot = await send(alice.token, { to: 'robo', amountMicro: '1000000' });
    expect(toBot.body.counterparty).toMatchObject({ handle: 'robo', isBot: true });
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

  it('I70: allows one sender at most 20 transfers to one recipient in 24 hours (review of #97)', async () => {
    const { alice } = await pair();
    const carol = await personWithToken('carol');
    await giveProfile(carol.account.id);
    const body = { to: 'bob', amountMicro: '10000' };
    // Sent at once: counted under the sender's lock, so exactly the limit gets through.
    const burst = await Promise.all(
      Array.from({ length: TRANSFERS_PER_RECIPIENT_PER_DAY + 5 }, () =>
        sendTransfer({ fromAccountId: alice.account.id, to: 'bob', amountMicro: 10_000n }, db).then(
          () => 'sent',
          (e) => e.code,
        ),
      ),
    );
    expect(burst.filter((r) => r === 'sent')).toHaveLength(TRANSFERS_PER_RECIPIENT_PER_DAY);
    expect(new Set(burst.filter((r) => r !== 'sent'))).toEqual(new Set(['too_many_transfers']));

    const over = await send(alice.token, body);
    expect([over.status, over.body.error.code]).toEqual([429, 'too_many_transfers']);
    expect(over.body.error.details.retryAfterSeconds).toBeGreaterThan(86_000);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(86_000);
    // Another recipient, and another sender, have their own count.
    expect((await send(alice.token, { ...body, to: 'carol' })).status).toBe(201);
    expect((await send(carol.token, body)).status).toBe(201);
    // A day later the oldest have left the window.
    await db.execute(sql`update transfers set created_at = created_at - interval '25 hours'`);
    expect((await send(alice.token, body)).status).toBe(201);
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

describe('GET /accounts?q=, finding whom to send money to (issue #70)', () => {
  const find = (token: string | undefined, query: string) => api('GET', `/accounts?${query}`, { token });
  const handles = (r: { body: { items: { handle: string }[] } }) => r.body.items.map((i) => i.handle);

  it('I70: finds traders with a profile by the start of their handle or of a word of their name', async () => {
    const { alice } = await pair(); // bob has a profile
    const ada = await createAccount({ handle: 'ada-l', displayName: 'Ada Lovelace' }, db);
    await giveProfile(ada.id);
    const boris = await createAccount({ handle: 'boris', displayName: 'Boris Bot', isBot: true }, db);
    await giveProfile(boris.id);

    const byHandle = await find(alice.token, 'q=bo');
    expect(byHandle.status).toBe(200);
    expect(handles(byHandle)).toEqual(['bob', 'boris']);
    expect(byHandle.body.items[1]).toMatchObject({ displayName: 'Boris Bot', isBot: true });
    expect(byHandle.body.items[0].url).toMatch(/\/u\/bob$/);
    expect(handles(await find(alice.token, 'q=BOB'))).toEqual(['bob']);
    // A word of the name, not the middle of one.
    expect(handles(await find(alice.token, 'q=love'))).toEqual(['ada-l']);
    expect(handles(await find(alice.token, 'q=velace'))).toEqual([]);
    expect(byHandle.headers.get('x-ratelimit-limit')).toBeTruthy();
  });

  it('I70: never shows an account without a profile, a house account or a market maker', async () => {
    const { alice } = await pair();
    await personWithToken('bobby'); // signed up, nothing public
    const market = await giveProfile(alice.account.id);
    expect(handles(await find(alice.token, 'q=bob'))).toEqual(['bob']);
    expect(handles(await find(alice.token, 'q=market'))).toEqual([]);
    expect(handles(await find(alice.token, `q=${encodeURIComponent(`market:${market.slug}`)}`))).toEqual([]);
    expect(handles(await find(alice.token, 'q=maker'))).toEqual([]);
  });

  it('I70: is bounded: a short query, at most 10 results, wildcards taken literally, signed in only', async () => {
    const { alice } = await pair();
    for (let i = 0; i < 12; i += 1) {
      const a = await createAccount({ handle: `twin-${String(i).padStart(2, '0')}`, displayName: `Twin ${i}` }, db);
      await giveProfile(a.id);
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
  it('I70: never spends more than the balance, and conserves the supply, with sends racing both ways', async () => {
    const { alice, bob } = await pair();
    await giveProfile(alice.account.id);
    const aliceStart = await balanceOf(alice.account.id);
    const bobStart = await balanceOf(bob.account.id);
    const supply = await totalBalance();
    const amount = (aliceStart * 3n) / 10n; // 30%: at most three of five fit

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
    for (const f of failures)
      expect((f as PromiseRejectedResult).reason).toMatchObject({ code: 'insufficient_balance' });
    expect(results.slice(5).every((r) => r.status === 'fulfilled')).toBe(true);
    expect(aliceSent).toBe(3);

    const aliceNow = await balanceOf(alice.account.id);
    expect(aliceNow).toBe(aliceStart - BigInt(aliceSent) * amount + 5_000_000n);
    expect(aliceNow).toBeGreaterThanOrEqual(0n);
    expect(await balanceOf(bob.account.id)).toBe(bobStart + BigInt(aliceSent) * amount - 5_000_000n);
    expect(await totalBalance()).toBe(supply);
    expect(await reconcileBalances(db)).toEqual([]);
  });
});

describe('transfers during settlement (review of #97)', () => {
  it('I70: markets settle while their traders send each other money, and no settlement fails', async () => {
    const traders = await Promise.all(['t0', 't1', 't2', 't3', 't4', 't5'].map((h) => makeTrader(h)));
    for (let round = 0; round < 4; round += 1) {
      // Each round sends the same pairs often: move earlier rounds' transfers out of the 24-hour limit.
      await db.execute(sql`update transfers set created_at = created_at - interval '2 days'`);
      // Every trader opens a market (and so has a profile) and buys YES in everyone else's: a settlement pays
      // the winners and then the creator, who holds nothing in it, so its locks are not in id order by themselves.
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
