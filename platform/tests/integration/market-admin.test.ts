/**
 * Issue #16: admins pause, resume and void markets. Against a real Postgres; verdicts are made up
 * (`scripts/stand-in.ts`).
 */
import { and, asc, eq, like } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { getPool } from '@/db';
import { accounts, events, ledgerEntries, marketAdminEvents, markets, positions, submissions } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import type { SubmissionLocator } from '@/lib/locators';
import { subjectOf } from '@/server/compute/submission';
import {
  createMarket,
  makerValueMicro,
  PAUSE_EXTENSION_MAX_MS,
  pauseMarket,
  quote,
  resolve,
  resumeMarket,
  trade,
  voidMarket,
  type Fill,
} from '@/server/engine';
import { reconcileBalances } from '@/server/ledger';
import { alarmLongPauses, pause, previewVoid, resume, setBlock, voidIt } from '@/server/market-admin';
import { MemoryAlarms } from '@/server/verification/alarms';
import { createSubmission, finishSnapshots, HELD } from '@/server/submissions';
import { settleDue } from '@/server/verification/outcome';
import { decide } from '../../scripts/stand-in';
import { sendTransfer } from '@/server/transfers';
import { TRANSFER_MIN_MICRO } from '@/lib/transfer-limits';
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

const MAX = 10n ** 15n;
const DAY_MS = 86_400_000;

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

async function setUp() {
  const creator = await makeTrader('creator');
  const admin = await makeTrader('admin');
  const market = await makeMarket(creator.id);
  return { creator, admin, market };
}

const marketRow = async (id: string) => (await db.select().from(markets).where(eq(markets.id, id)))[0];
const submissionRow = async (id: string) => (await db.select().from(submissions).where(eq(submissions.id, id)))[0];
const runOf = async (submissionId: string) =>
  (
    await db
      .select()
      .from(runs)
      .where(eq(runs.subject, subjectOf(submissionId)))
  )[0];

const locator = (n: number): SubmissionLocator => ({
  git: { repoUrl: 'https://github.com/example/solution', commit: String(n).padStart(40, '0') },
  params: { module: 'Solution' },
});

/** What an account paid into a market in net: its buys' cost minus its sells' proceeds. */
function netOf(fills: Fill[], accountId: string): bigint {
  return fills.filter((f) => f.accountId === accountId).reduce((sum, f) => sum + f.costMicro, 0n);
}

/** Waits until `n` backends wait for a lock: the calls started meanwhile are queued on the market's row. */
async function lockWaiters(n: number): Promise<void> {
  for (let i = 0; i < 250; i += 1) {
    const { rows } = await getPool().query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (rows[0].n >= n) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`fewer than ${n} waiting for a lock`);
}

/** Holds the market's row lock in a transaction of its own until `release` is called. */
async function holdMarket(marketId: string) {
  const client = await getPool().connect();
  await client.query('begin');
  await client.query('select 1 from markets where id = $1 for update', [marketId]);
  return async () => {
    await client.query('commit');
    client.release();
  };
}

describe('#16 pausing a market', () => {
  it('#16 refuses quotes and orders while paused, with market_paused and the reason, and resume restores them', async () => {
    const { admin, market } = await setUp();
    const alice = await makeTrader('alice');
    await trade(alice.id, market.marketId, market.yes, 10_000_000n, MAX, null, db);

    await pause(market.marketId, admin.id, 'the verifier accepts sorry', db);
    const refused = { code: 'market_paused', details: { reason: 'the verifier accepts sorry' } };
    await expect(quote(market.marketId, market.yes, 1_000_000n, db)).rejects.toMatchObject(refused);
    await expect(trade(alice.id, market.marketId, market.yes, 1_000_000n, MAX, null, db)).rejects.toMatchObject(
      refused,
    );
    // Selling is a trade too.
    await expect(trade(alice.id, market.marketId, market.yes, -1_000_000n, MAX, null, db)).rejects.toMatchObject(
      refused,
    );
    expect(await marketRow(market.marketId)).toMatchObject({
      status: 'open',
      pauseReason: 'the verifier accepts sorry',
      pausedBy: admin.id,
    });

    await resume(market.marketId, admin.id, 'the verifier is fixed', db);
    expect(await quote(market.marketId, market.yes, 1_000_000n, db)).toMatchObject({ sharesMicro: 1_000_000n });
    await trade(alice.id, market.marketId, market.yes, 1_000_000n, MAX, null, db);
    expect((await marketRow(market.marketId)).pausedAt).toBeNull();
  });

  it('#16 can’t pause twice, resume what isn’t paused, or act on a resolved market', async () => {
    const { admin, market } = await setUp();
    await expect(resumeMarket(market.marketId, admin.id, 'r', db)).rejects.toMatchObject({
      code: 'market_not_paused',
    });
    await pauseMarket(market.marketId, admin.id, 'r', db);
    await expect(pauseMarket(market.marketId, admin.id, 'r', db)).rejects.toMatchObject({ code: 'market_paused' });
    await resumeMarket(market.marketId, admin.id, 'r', db);
    await resolve(market.marketId, 'no', null, db);
    await expect(pauseMarket(market.marketId, admin.id, 'r', db)).rejects.toMatchObject({
      code: 'market_already_resolved',
    });
    await expect(voidMarket(market.marketId, admin.id, 'r', db)).rejects.toMatchObject({
      code: 'market_already_resolved',
    });
  });

  it('#16 records each pause, resume and void with the admin and the reason, and logs an event for each', async () => {
    const { admin, market } = await setUp();
    await pause(market.marketId, admin.id, 'first look', db);
    await resume(market.marketId, admin.id, 'looks fine', db);
    await pause(market.marketId, admin.id, 'second look', db);
    await voidIt(market.marketId, admin.id, 'it was broken', db);
    const rows = await db
      .select()
      .from(marketAdminEvents)
      .where(eq(marketAdminEvents.marketId, market.marketId))
      .orderBy(asc(marketAdminEvents.id));
    expect(rows.map((r) => [r.action, r.actorId, r.reason])).toEqual([
      ['paused', admin.id, 'first look'],
      ['resumed', admin.id, 'looks fine'],
      ['paused', admin.id, 'second look'],
      ['voided', admin.id, 'it was broken'],
    ]);
    // The global log is written in the background, after the commit.
    for (let i = 0; i < 100; i += 1) {
      const logged = await db.select().from(events).where(like(events.kind, 'market.%'));
      if (logged.length >= 5) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const logged = await db.select().from(events).where(eq(events.marketId, market.marketId));
    expect(logged.filter((e) => e.kind !== 'market.created').map((e) => [e.kind, e.accountId])).toEqual(
      expect.arrayContaining([
        ['market.paused', admin.id],
        ['market.resumed', admin.id],
        ['market.voided', admin.id],
      ]),
    );
  });

  it('#16 a trade waiting for the market’s lock while it is paused is refused', async () => {
    const { admin, market } = await setUp();
    const alice = await makeTrader('alice');
    const release = await holdMarket(market.marketId);
    const paused = pauseMarket(market.marketId, admin.id, 'r', db);
    await lockWaiters(1);
    const traded = trade(alice.id, market.marketId, market.yes, 1_000_000n, MAX, null, db).catch((e: unknown) => e);
    await lockWaiters(2);
    await release();
    await paused;
    expect(await traded).toMatchObject({ code: 'market_paused' });
    expect(await balanceOf(alice.id)).toBe(STARTING_MICRO);
  });
});

describe('#16 submissions to a paused market are held', () => {
  it('#16 stores a submission made while paused without a run, and starts its run on resume', async () => {
    const { admin, market } = await setUp();
    const prover = await makeTrader('prover');
    await pause(market.marketId, admin.id, 'r', db);
    const { submission, created } = await createSubmission({
      marketId: market.marketId,
      accountId: prover.id,
      locator: locator(1),
    });
    expect(created).toBe(true);
    expect(submission).toMatchObject({ status: 'queued' });
    expect(submission.heldAt).not.toBeNull();
    expect(await runOf(submission.id)).toBeUndefined();
    // The minute's cron leaves it held.
    await finishSnapshots(db);
    expect(await runOf(submission.id)).toBeUndefined();

    await resume(market.marketId, admin.id, 'r', db);
    expect((await submissionRow(submission.id)).heldAt).toBeNull();
    expect(await runOf(submission.id)).toMatchObject({ status: 'running' });
  });

  it('#16 the API shows a held submission as held', async () => {
    const { admin, market } = await setUp();
    const prover = await personWithToken('prover');
    await pause(market.marketId, admin.id, 'r', db);
    const res = await api('POST', `/markets/${market.marketId}/submissions`, {
      token: prover.token,
      body: { locator: locator(1) },
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'queued', held: true });
  });

  it('#16 runs a submission that another, unpaused market on its pair counts', async () => {
    const { admin, creator, market } = await setUp();
    const later = await createMarket(
      {
        challengeId: market.challenge.id,
        verifierId: market.verifier.id,
        creatorId: creator.id,
        dueAt: new Date(Date.now() + 60 * DAY_MS),
      },
      db,
    );
    const prover = await makeTrader('prover');
    await pause(market.marketId, admin.id, 'r', db);
    const { submission } = await createSubmission({
      marketId: later.marketId,
      accountId: prover.id,
      locator: locator(1),
    });
    expect(submission.heldAt).toBeNull();
    expect(await runOf(submission.id)).toMatchObject({ status: 'running' });
    // Its pass resolves the market that isn't paused, and the paused one once it is resumed.
    await decide(db, submission.id, { verdict: 'passed', reason: 'ok' });
    expect((await marketRow(later.marketId)).status).toBe('resolved');
    expect((await marketRow(market.marketId)).status).toBe('open');
    await resume(market.marketId, admin.id, 'r', db);
    expect(await marketRow(market.marketId)).toMatchObject({ status: 'resolved', resolvedSubmissionId: submission.id });
  });

  it('#16 review-132: held submissions have a cap of their own, and leave the places for runs free', async () => {
    const { admin, creator, market } = await setUp();
    const other = await makeMarket(creator.id, 'other-challenge');
    const prover = await makeTrader('prover');
    await pause(market.marketId, admin.id, 'r', db);
    for (let n = 1; n <= HELD; n += 1) {
      await createSubmission({ marketId: market.marketId, accountId: prover.id, locator: locator(n) });
    }
    await expect(
      createSubmission({ marketId: market.marketId, accountId: prover.id, locator: locator(99) }),
    ).rejects.toMatchObject({ code: 'too_many_held' });
    // A market that isn't paused still takes its submissions, and runs them.
    const { submission } = await createSubmission({
      marketId: other.marketId,
      accountId: prover.id,
      locator: locator(100),
    });
    expect(await runOf(submission.id)).toMatchObject({ status: 'running' });
  });

  it('#16 voiding ends the submissions it held, without a run', async () => {
    const { admin, market } = await setUp();
    const prover = await makeTrader('prover');
    await pause(market.marketId, admin.id, 'r', db);
    const { submission } = await createSubmission({
      marketId: market.marketId,
      accountId: prover.id,
      locator: locator(1),
    });
    await voidIt(market.marketId, admin.id, 'broken verifier', db);
    expect(await submissionRow(submission.id)).toMatchObject({
      status: 'couldnt_finish',
      reason: 'market_voided',
      heldAt: null,
    });
    expect(await runOf(submission.id)).toBeUndefined();
    // And a voided market takes no more.
    await expect(
      createSubmission({ marketId: market.marketId, accountId: prover.id, locator: locator(2) }),
    ).rejects.toMatchObject({ code: 'market_not_open' });
  });
});

describe('#16 a paused market doesn’t settle', () => {
  it('#16 a pass that arrives while paused resolves YES only once resumed', async () => {
    const { admin, market } = await setUp();
    const prover = await makeTrader('prover');
    const { submission } = await createSubmission({
      marketId: market.marketId,
      accountId: prover.id,
      locator: locator(1),
    });
    await pause(market.marketId, admin.id, 'r', db);
    await decide(db, submission.id, { verdict: 'passed', reason: 'ok' });
    expect((await marketRow(market.marketId)).status).toBe('open');
    expect(await resolve(market.marketId, 'yes', submission.id, db)).toBe(false);

    await resume(market.marketId, admin.id, 'r', db);
    expect(await marketRow(market.marketId)).toMatchObject({ status: 'resolved', resolvedSubmissionId: submission.id });
  });

  it('#16 a market paused after its due date doesn’t settle while paused, and settles NO once resumed', async () => {
    const { admin, market } = await setUp();
    const prover = await makeTrader('prover');
    const { submission } = await createSubmission({
      marketId: market.marketId,
      accountId: prover.id,
      locator: locator(1),
    });
    await decide(db, submission.id, { verdict: 'rejected', reason: 'sorry' });
    const due = new Date(Date.now() - 1000);
    await db.update(markets).set({ dueAt: due }).where(eq(markets.id, market.marketId));
    await pause(market.marketId, admin.id, 'r', db);
    expect(await settleDue(null, db)).toEqual([]);
    expect((await marketRow(market.marketId)).status).toBe('open');

    await resume(market.marketId, admin.id, 'r', db);
    const m = await marketRow(market.marketId);
    // Paused after the due date: the due date stays, and the verdicts so far decide it.
    expect(m.dueAt).toEqual(due);
    expect(m).toMatchObject({ status: 'resolved', resolvedSubmissionId: null });
    expect(m.resolvedOutcomeId).toBe(market.no);
  });

  it('#16 resuming moves the due date out by the length of a pause that began before it', async () => {
    const { admin, market } = await setUp();
    const alice = await makeTrader('alice');
    const pausedAt = new Date(Date.now() - 3 * DAY_MS);
    const due = new Date(Date.now() - DAY_MS);
    await pause(market.marketId, admin.id, 'r', db);
    // Paused three days ago, due one day ago: its traders lost the last two days before it.
    await db.update(markets).set({ pausedAt, dueAt: due }).where(eq(markets.id, market.marketId));
    expect(await settleDue(null, db)).toEqual([]);

    const before = Date.now();
    await resume(market.marketId, admin.id, 'r', db);
    const m = await marketRow(market.marketId);
    const lost = m.dueAt.getTime() - due.getTime();
    expect(lost).toBeGreaterThanOrEqual(before - pausedAt.getTime());
    expect(lost).toBeLessThan(Date.now() - pausedAt.getTime() + 1);
    // Two days of trading left, as when it was paused.
    expect(m.status).toBe('open');
    await trade(alice.id, market.marketId, market.yes, 1_000_000n, MAX, null, db);
  });

  it('#16 a submission made while paused counts once resumed, the due date moved out', async () => {
    const { admin, market } = await setUp();
    const prover = await makeTrader('prover');
    await pause(market.marketId, admin.id, 'r', db);
    const { submission } = await createSubmission({
      marketId: market.marketId,
      accountId: prover.id,
      locator: locator(1),
    });
    await db.update(markets).set({ dueAt: new Date() }).where(eq(markets.id, market.marketId));
    await resume(market.marketId, admin.id, 'r', db);
    expect((await marketRow(market.marketId)).status).toBe('open');
    await decide(db, submission.id, { verdict: 'passed', reason: 'ok' });
    expect(await marketRow(market.marketId)).toMatchObject({ status: 'resolved', resolvedSubmissionId: submission.id });
  });

  it('#16 alarms about a market paused for more than a day, once a day', async () => {
    const { admin, market } = await setUp();
    await pause(market.marketId, admin.id, 'the verifier accepts sorry', db);
    const { pausedAt } = await marketRow(market.marketId);
    const at = (ms: number) => new Date(pausedAt!.getTime() + ms);
    const alarms = new MemoryAlarms();
    expect(await alarmLongPauses(db, alarms, at(DAY_MS - 60_000))).toEqual([]);
    expect(await alarmLongPauses(db, alarms, at(DAY_MS + 30_000))).toEqual([market.marketId]);
    expect(await alarmLongPauses(db, alarms, at(DAY_MS + 3_600_000))).toEqual([]);
    // A day after the last one: when it last went off is stored, so a cron that missed a minute still raises it.
    expect(await alarmLongPauses(db, alarms, at(2 * DAY_MS + 10_000))).toEqual([]);
    expect(await alarmLongPauses(db, alarms, at(2 * DAY_MS + 5 * 60_000))).toEqual([market.marketId]);
    expect(alarms.raised.map((a) => [a.kind, a.marketId])).toEqual([
      ['market_paused_long', market.marketId],
      ['market_paused_long', market.marketId],
    ]);
    expect(alarms.raised[1].message).toContain('2 days');
    await resume(market.marketId, admin.id, 'r', db);
    expect(await alarmLongPauses(db, alarms, at(3 * DAY_MS + 10_000))).toEqual([]);
  });
});

describe('#16 voiding a market reverses every order', () => {
  it('#16 refunds what each account paid in net, takes back what a round-tripper gained, and returns the collateral', async () => {
    const { admin, creator, market } = await setUp();
    const alice = await makeTrader('alice');
    const bob = await makeTrader('bob');
    const carol = await makeTrader('carol');
    const dave = await makeTrader('dave');
    const fills: Fill[] = [];
    const t = async (who: string, outcome: string, shares: bigint) =>
      fills.push(await trade(who, market.marketId, outcome, shares, MAX, null, db));
    await t(carol.id, market.yes, 40_000_000n);
    await t(alice.id, market.yes, 50_000_000n);
    await t(bob.id, market.no, 30_000_000n);
    await t(dave.id, market.yes, 200_000_000n);
    // Carol sells above what she paid: a realised gain.
    await t(carol.id, market.yes, -40_000_000n);
    // Alice sells part of hers: she still paid in on net.
    await t(alice.id, market.yes, -10_000_000n);
    // The creator trades too.
    await t(creator.id, market.no, 5_000_000n);
    expect(netOf(fills, carol.id)).toBeLessThan(0n);

    const maker = (await marketRow(market.marketId)).makerAccountId;
    const totalBefore = await totalBalance();
    const voided = await voidIt(market.marketId, admin.id, 'the verifier accepts sorry', db);
    expect(voided.shortfallMicro).toBe(0n);
    expect(voided.clawbacks).toEqual([
      {
        accountId: carol.id,
        handle: 'carol',
        owedMicro: -netOf(fills, carol.id),
        collectedMicro: -netOf(fills, carol.id),
        debtMicro: 0n,
      },
    ]);
    expect(voided.creatorMicro).toBe(market.collateralMicro + netOf(fills, creator.id));

    // As if the market had never been: everyone has what they had before it.
    for (const a of [alice, bob, carol, dave]) expect(await balanceOf(a.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(maker)).toBe(0n);

    const held = await db.select().from(positions);
    expect(held.every((p) => p.sharesMicro === 0n)).toBe(true);
    expect(await marketRow(market.marketId)).toMatchObject({
      status: 'voided',
      voidReason: 'the verifier accepts sorry',
      voidedBy: admin.id,
      resolvedOutcomeId: null,
    });
    const refunds = await db.select().from(ledgerEntries).where(eq(ledgerEntries.reason, 'refund'));
    expect(refunds.reduce((sum, r) => sum + r.deltaMicro, 0n)).toBe(0n);
    expect(await totalBalance()).toBe(totalBefore);
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it('#16 two accounts wash-trading through the market gain nothing from a void', async () => {
    const { admin, creator, market } = await setUp();
    const sybilA = await makeTrader('sybil-a');
    const sybilB = await makeTrader('sybil-b');
    // A buys cheap, B pushes the price up, A sells high to the maker, B sells low.
    await trade(sybilA.id, market.marketId, market.yes, 100_000_000n, MAX, null, db);
    await trade(sybilB.id, market.marketId, market.yes, 300_000_000n, MAX, null, db);
    await trade(sybilA.id, market.marketId, market.yes, -100_000_000n, MAX, null, db);
    await trade(sybilB.id, market.marketId, market.yes, -300_000_000n, MAX, null, db);
    expect(await balanceOf(sybilA.id)).toBeGreaterThan(STARTING_MICRO);

    await voidIt(market.marketId, admin.id, 'r', db);
    expect((await balanceOf(sybilA.id)) + (await balanceOf(sybilB.id))).toBe(2n * STARTING_MICRO);
    expect(await balanceOf(sybilA.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO);
  });

  it('#16 review-132 item 1: a gainer who spent its gain owes it, as debt, only once the admin accepted it', async () => {
    const { admin, creator, market } = await setUp();
    const gainer = await makeTrader('gainer');
    const honest = await makeTrader('honest');
    const spender = await makeTrader('elsewhere');
    const other = await makeMarket(spender.id, 'other-market');
    await trade(gainer.id, market.marketId, market.yes, 100_000_000n, MAX, null, db);
    await trade(honest.id, market.marketId, market.yes, 300_000_000n, MAX, null, db);
    await trade(gainer.id, market.marketId, market.yes, -100_000_000n, MAX, null, db);
    const gain = (await balanceOf(gainer.id)) - STARTING_MICRO;
    expect(gain).toBeGreaterThan(0n);
    // The gainer spends nearly everything elsewhere: the most YES shares its balance buys there.
    const balance = await balanceOf(gainer.id);
    let lo = 1_000_000n;
    let hi = balance * 4n;
    while (hi - lo > 1_000n) {
      const mid = (lo + hi) / 2n;
      if ((await quote(other.marketId, other.yes, mid, db)).costMicro <= balance) lo = mid;
      else hi = mid;
    }
    await trade(gainer.id, other.marketId, other.yes, lo, balance, null, db);
    const left = await balanceOf(gainer.id);
    expect(left).toBeLessThan(gain);

    const preview = await previewVoid(market.marketId, admin.id, db);
    expect(preview.stake).toBe(false);
    expect(preview.clawbacks).toEqual([
      { accountId: gainer.id, handle: 'gainer', owedMicro: gain, collectedMicro: left, debtMicro: gain - left },
    ]);
    expect(preview.shortfallMicro).toBe(gain - left);

    // Not accepted: refused, with the amount.
    await expect(voidIt(market.marketId, admin.id, 'r', db)).rejects.toMatchObject({
      code: 'void_shortfall',
      details: { shortfallMicro: (gain - left).toString() },
    });
    expect((await marketRow(market.marketId)).status).toBe('open');

    const totalBefore = await totalBalance();
    const voided = await voidIt(market.marketId, admin.id, 'r', db, preview.shortfallMicro);
    expect(voided.shortfallMicro).toBe(gain - left);
    // Every refund is whole, the creator's collateral too; the gainer owes what it spent.
    expect(await balanceOf(honest.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(gainer.id)).toBe(left - gain);
    expect(await db.select().from(accounts).where(eq(accounts.handle, 'house:treasury'))).toEqual([]);
    // The event keeps the debt and the most the admin accepted.
    const [event] = await db.select().from(marketAdminEvents).where(eq(marketAdminEvents.action, 'voided'));
    expect(event).toMatchObject({ shortfallMicro: gain - left, maxShortfallMicro: gain - left });
    expect(await balanceOf((await marketRow(market.marketId)).makerAccountId)).toBe(0n);
    expect(await totalBalance()).toBe(totalBefore);
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it('#16 an admin who traded in the market or opened it can’t void it, and the attempt is flagged', async () => {
    const { admin, creator, market } = await setUp();
    const other = await makeTrader('other-admin');
    await trade(admin.id, market.marketId, market.yes, 50_000_000n, MAX, null, db);
    expect((await previewVoid(market.marketId, admin.id, db)).stake).toBe(true);
    await expect(voidIt(market.marketId, admin.id, 'mine', db)).rejects.toMatchObject({ code: 'admin_has_stake' });
    await expect(voidIt(market.marketId, creator.id, 'mine too', db)).rejects.toMatchObject({
      code: 'admin_has_stake',
    });
    expect((await marketRow(market.marketId)).status).toBe('open');
    const flagged = await db
      .select()
      .from(marketAdminEvents)
      .where(eq(marketAdminEvents.marketId, market.marketId))
      .orderBy(asc(marketAdminEvents.id));
    expect(flagged.map((r) => [r.action, r.actorId, r.reason])).toEqual([
      ['void_refused', admin.id, 'mine'],
      ['void_refused', creator.id, 'mine too'],
    ]);
    // Another admin can.
    await voidIt(market.marketId, other.id, 'r', db);
    expect(await balanceOf(admin.id)).toBe(STARTING_MICRO);
  });

  it('#16 can be done once only, paused or not, and the market then takes no trades, pause or resolution', async () => {
    const { admin, market } = await setUp();
    const alice = await makeTrader('alice');
    await pauseMarket(market.marketId, admin.id, 'r', db);
    await voidMarket(market.marketId, admin.id, 'r', db);
    expect((await marketRow(market.marketId)).pausedAt).toBeNull();
    await expect(voidMarket(market.marketId, admin.id, 'r', db)).rejects.toMatchObject({ code: 'market_not_open' });
    await expect(pauseMarket(market.marketId, admin.id, 'r', db)).rejects.toMatchObject({ code: 'market_not_open' });
    await expect(trade(alice.id, market.marketId, market.yes, 1_000_000n, MAX, null, db)).rejects.toMatchObject({
      code: 'market_not_open',
    });
    expect(await resolve(market.marketId, 'yes', null, db)).toBe(false);
    expect((await marketRow(market.marketId)).status).toBe('voided');
  });

  it('#16 a trade queued before the void is refunded, and one queued after it is refused', async () => {
    const { admin, market } = await setUp();
    const alice = await makeTrader('alice');
    const bob = await makeTrader('bob');
    const release = await holdMarket(market.marketId);
    const first = trade(alice.id, market.marketId, market.yes, 20_000_000n, MAX, null, db);
    await lockWaiters(1);
    const voided = voidMarket(market.marketId, admin.id, 'r', db);
    await lockWaiters(2);
    const late = trade(bob.id, market.marketId, market.yes, 1_000_000n, MAX, null, db).catch((e: unknown) => e);
    await lockWaiters(3);
    await release();
    await first;
    await voided;
    expect(await late).toMatchObject({ code: 'market_not_open' });
    expect(await balanceOf(alice.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(bob.id)).toBe(STARTING_MICRO);
  });

  it('#16 ends a running submission that only the voided market counts, and ignores its verdict', async () => {
    const { admin, market } = await setUp();
    const prover = await makeTrader('prover');
    const { submission } = await createSubmission({
      marketId: market.marketId,
      accountId: prover.id,
      locator: locator(1),
    });
    expect(await runOf(submission.id)).toMatchObject({ status: 'running' });
    await voidIt(market.marketId, admin.id, 'r', db);
    expect(await submissionRow(submission.id)).toMatchObject({ status: 'couldnt_finish', reason: 'market_voided' });
    // The run can't be stopped from here; what it decides is ignored.
    await decide(db, submission.id, { verdict: 'passed', reason: 'ok' });
    expect(await submissionRow(submission.id)).toMatchObject({ status: 'couldnt_finish', reason: 'market_voided' });
    expect((await marketRow(market.marketId)).status).toBe('voided');
  });

  it('#16 keeps a running submission that another market on its pair still counts', async () => {
    const { admin, creator, market } = await setUp();
    const later = await createMarket(
      {
        challengeId: market.challenge.id,
        verifierId: market.verifier.id,
        creatorId: creator.id,
        dueAt: new Date(Date.now() + 60 * DAY_MS),
      },
      db,
    );
    const prover = await makeTrader('prover');
    const { submission } = await createSubmission({
      marketId: market.marketId,
      accountId: prover.id,
      locator: locator(1),
    });
    await voidIt(market.marketId, admin.id, 'r', db);
    expect((await submissionRow(submission.id)).status).toBe('queued');
    await decide(db, submission.id, { verdict: 'passed', reason: 'ok' });
    expect((await marketRow(later.marketId)).status).toBe('resolved');
  });
});

describe('#16 blocking a verifier or a challenge pauses its markets', () => {
  async function twoMarkets() {
    const { admin, creator, market } = await setUp();
    const second = await makeMarket(creator.id, 'second-challenge');
    return { admin, creator, market, second };
  }

  it('#16 blocking a verifier pauses its open markets, and unblocking resumes those it paused', async () => {
    const { admin, market, second } = await twoMarkets();
    // Paused by hand before: the block leaves it as it is, and unblocking doesn't resume it.
    await pause(second.marketId, admin.id, 'by hand', db);
    const paused = await setBlock({ kind: 'verifier', id: market.verifier.id }, 'accepts sorry', admin.id, db);
    expect(paused).toEqual([market.marketId]);
    expect(await marketRow(market.marketId)).toMatchObject({
      pausedFor: 'verifier',
      pauseReason: 'Its verifier was blocked: accepts sorry',
    });
    expect(await marketRow(second.marketId)).toMatchObject({ pausedFor: 'admin', pauseReason: 'by hand' });

    const resumed = await setBlock({ kind: 'verifier', id: market.verifier.id }, null, admin.id, db);
    expect(resumed).toEqual([market.marketId]);
    expect((await marketRow(market.marketId)).pausedAt).toBeNull();
    expect((await marketRow(second.marketId)).pausedFor).toBe('admin');
  });

  it('#16 blocking a challenge pauses its markets and refuses new ones; a market stays paused while either is blocked', async () => {
    const { admin, creator, market } = await twoMarkets();
    await setBlock({ kind: 'challenge', id: market.challenge.id }, 'misformalised', admin.id, db);
    expect(await marketRow(market.marketId)).toMatchObject({ pausedFor: 'challenge' });
    await expect(
      createMarket(
        {
          challengeId: market.challenge.id,
          verifierId: market.verifier.id,
          creatorId: creator.id,
          dueAt: new Date(Date.now() + 90 * DAY_MS),
        },
        db,
      ),
    ).rejects.toMatchObject({ code: 'challenge_blocked' });

    await setBlock({ kind: 'verifier', id: market.verifier.id }, 'accepts sorry', admin.id, db);
    // Unblocking the challenge while the verifier is blocked keeps it paused, now for the verifier.
    await setBlock({ kind: 'challenge', id: market.challenge.id }, null, admin.id, db);
    expect(await marketRow(market.marketId)).toMatchObject({
      pausedFor: 'verifier',
      pauseReason: 'Its verifier was blocked: accepts sorry',
    });
    await setBlock({ kind: 'verifier', id: market.verifier.id }, null, admin.id, db);
    expect((await marketRow(market.marketId)).pausedAt).toBeNull();
  });

  it('#16 the block endpoints are for admins only and pause over the API', async () => {
    const creator = await makeTrader('creator');
    const market = await makeMarket(creator.id);
    const trader = await personWithToken('trader', ['read', 'trade']);
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const body = { reason: 'misformalised' };
    const path = `/challenges/${market.challenge.id}/block`;
    expect((await api('PUT', path, { token: trader.token, body })).status).toBe(403);
    const blocked = await api('PUT', path, { token: admin.token, body });
    expect(blocked.status).toBe(200);
    expect(blocked.body).toMatchObject({ blockedReason: 'misformalised', changedMarkets: [market.marketId] });
    const shown = await api('GET', `/markets/${market.marketId}`);
    expect(shown.body).toMatchObject({ pause: { reason: 'Its challenge was blocked: misformalised' } });

    const verifierBlock = await api('PUT', `/verifiers/${market.verifier.id}/block`, {
      token: admin.token,
      body: { reason: 'accepts sorry' },
    });
    expect(verifierBlock.status).toBe(200);
    const unblocked = await api('PUT', path, { token: admin.token, body: { reason: null } });
    expect(unblocked.body).toMatchObject({ blockedReason: null, changedMarkets: [] });
    expect((await marketRow(market.marketId)).pausedFor).toBe('verifier');
  });
});

describe('#16 over the API', () => {
  it('#16 pause, resume and void are for admins only', async () => {
    const creator = await makeTrader('creator');
    const market = await makeMarket(creator.id);
    const trader = await personWithToken('trader', ['read', 'trade']);
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const body = { reason: 'the verifier accepts sorry' };
    for (const action of ['pause', 'resume', 'void']) {
      const res = await api('POST', `/markets/${market.marketId}/${action}`, { token: trader.token, body });
      expect(res.status).toBe(403);
      expect((await api('POST', `/markets/${market.marketId}/${action}`, { body })).status).toBe(401);
    }
    expect((await marketRow(market.marketId)).pausedAt).toBeNull();

    const paused = await api('POST', `/markets/${market.marketId}/pause`, { token: admin.token, body });
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ status: 'open', pause: { reason: body.reason }, voided: null });
    const order = await api('POST', `/markets/${market.marketId}/orders`, {
      token: trader.token,
      body: { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '1000000000' },
    });
    expect(order.status).toBe(409);
    expect(order.body).toMatchObject({ error: { code: 'market_paused' } });
    const quoted = await api('POST', `/markets/${market.marketId}/quote`, {
      body: { outcome: 'yes', sharesMicro: '1000000' },
    });
    expect(quoted.body).toMatchObject({ error: { code: 'market_paused' } });

    const resumed = await api('POST', `/markets/${market.marketId}/resume`, { token: admin.token, body });
    expect(resumed.body).toMatchObject({ pause: null });
    expect((await api('GET', `/markets/${market.marketId}/void/preview`, { token: trader.token })).status).toBe(403);
    const preview = await api('GET', `/markets/${market.marketId}/void/preview`, { token: admin.token });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ refunds: [], clawbacks: [], shortfallMicro: '0', stake: false });
    const voided = await api('POST', `/markets/${market.marketId}/void`, { token: admin.token, body });
    expect(voided.status).toBe(200);
    expect(voided.body).toMatchObject({
      market: { status: 'voided', voided: { reason: body.reason }, resolvedOutcome: null },
      shortfallMicro: '0',
      creatorMicro: market.collateralMicro.toString(),
    });
    const listed = await api('GET', '/markets?status=voided');
    expect((listed.body as { items: { id: string }[] }).items.map((m) => m.id)).toEqual([market.marketId]);
    const openOnes = await api('GET', '/markets?status=open');
    expect((openOnes.body as { items: unknown[] }).items).toEqual([]);
    const again = await api('POST', `/markets/${market.marketId}/void`, { token: admin.token, body });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: { code: 'market_not_open' } });
  });

  it('#16 needs a reason', async () => {
    const creator = await makeTrader('creator');
    const market = await makeMarket(creator.id);
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    for (const body of [{}, { reason: '   ' }, { reason: 'x'.repeat(1001) }]) {
      const res = await api('POST', `/markets/${market.marketId}/pause`, { token: admin.token, body });
      expect(res.status).toBe(400);
    }
    expect((await marketRow(market.marketId)).pausedAt).toBeNull();
  });
});

describe('#16 conservation', () => {
  it('#16 balances plus the value of open markets stay what was granted through trades, a void and a resolution', async () => {
    const creator = await makeTrader('creator');
    const admin = await makeTrader('admin');
    const voided = await makeMarket(creator.id, 'to-void');
    const resolved = await makeMarket(creator.id, 'to-resolve');
    const open = await makeMarket(creator.id, 'stays-open');
    const traders = await Promise.all(['t1', 't2', 't3', 't4'].map((h) => makeTrader(h)));
    const granted = await totalBalance();
    // A fixed pseudo-random sequence of buys and sells across the three markets.
    let seed = 7;
    const next = () => (seed = (seed * 48271) % 2147483647);
    for (let i = 0; i < 60; i += 1) {
      const m = [voided, resolved, open][next() % 3];
      const who = traders[next() % traders.length];
      const outcome = next() % 2 ? m.yes : m.no;
      const [held] = await db
        .select()
        .from(positions)
        .where(and(eq(positions.accountId, who.id), eq(positions.outcomeId, outcome)));
      const shares = BigInt(1 + (next() % 50)) * 1_000_000n;
      const size = held && held.sharesMicro >= shares && next() % 3 === 0 ? -shares : shares;
      await trade(who.id, m.marketId, outcome, size, MAX, null, db);
    }
    await voidIt(voided.marketId, admin.id, 'r', db);
    await resolve(resolved.marketId, 'yes', null, db);
    const openRow = await marketRow(open.marketId);
    // The open market's maker holds C(q), each trade's cost rounded once in its favour.
    const slack = (await balanceOf(openRow.makerAccountId)) - (await makerValueMicro(open.marketId, db));
    expect(slack).toBeGreaterThanOrEqual(0n);
    expect(slack).toBeLessThanOrEqual(BigInt(openRow.orderCount));
    expect(await totalBalance()).toBe(granted);
    for (const m of [voided, resolved]) expect(await balanceOf((await marketRow(m.marketId)).makerAccountId)).toBe(0n);
    expect(await reconcileBalances(db)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// M1ngXU's review of #132 (round 33): `review-132 item N` names its point
// ---------------------------------------------------------------------------

/** Buys as many YES shares of `market` as `accountId`'s balance pays for, nearly all of it. */
async function spendOn(accountId: string, market: { marketId: string; yes: string }): Promise<bigint> {
  const balance = await balanceOf(accountId);
  let lo = 1_000_000n;
  let hi = balance * 4n;
  while (hi - lo > 1_000n) {
    const mid = (lo + hi) / 2n;
    if ((await quote(market.marketId, market.yes, mid, db)).costMicro <= balance) lo = mid;
    else hi = mid;
  }
  await trade(accountId, market.marketId, market.yes, lo, balance, null, db);
  return lo;
}

async function sharesOf(accountId: string, outcomeId: string): Promise<bigint> {
  const [row] = await db
    .select()
    .from(positions)
    .where(and(eq(positions.accountId, accountId), eq(positions.outcomeId, outcomeId)));
  return row?.sharesMicro ?? 0n;
}

/** Sets environment variables for the length of `run`. */
async function withEnv<T>(vars: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await run();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('#16 review-132 item 1: a void mints no money', () => {
  it.each([1, 3, 6])(
    '#16 review-132 item 1: %i accounts per side, the gain parked in a market of the group, gain nothing net',
    async (n) => {
      const { admin, market } = await setUp();
      const owner = await makeTrader('group-owner');
      const park = await makeMarket(owner.id, 'parking-lot');
      const takers: Awaited<ReturnType<typeof makeTrader>>[] = [];
      const pushers: Awaited<ReturnType<typeof makeTrader>>[] = [];
      for (let i = 0; i < n; i += 1) {
        takers.push(await makeTrader(`taker-${i}`));
        pushers.push(await makeTrader(`pusher-${i}`));
      }
      const parkMaker = (await marketRow(park.marketId)).makerAccountId;
      // What the group owns: its balances, and what the market it opened holds (its owner's again at q = 0).
      const wealth = async () => {
        let sum = await balanceOf(parkMaker);
        for (const a of [owner, ...takers, ...pushers]) sum += await balanceOf(a.id);
        return sum;
      };
      const before = await wealth();
      const totalBefore = await totalBalance();

      // The reviewer's probe: takers buy cheap, pushers push the price up, takers sell high and park the gain.
      for (const a of takers) await trade(a.id, market.marketId, market.yes, 100_000_000n, MAX, null, db);
      for (const b of pushers) await trade(b.id, market.marketId, market.yes, 300_000_000n, MAX, null, db);
      for (const a of takers) await trade(a.id, market.marketId, market.yes, -100_000_000n, MAX, null, db);
      for (const a of takers) await spendOn(a.id, park);
      for (const b of pushers) await trade(b.id, market.marketId, market.yes, -300_000_000n, MAX, null, db);

      const preview = await previewVoid(market.marketId, admin.id, db);
      expect(preview.shortfallMicro).toBeGreaterThan(0n);
      // Every taker gained (early pushers may too, selling after the later ones pushed the price up).
      expect(preview.clawbacks.map((c) => c.handle)).toEqual(expect.arrayContaining(takers.map((a) => a.handle)));
      await voidIt(market.marketId, admin.id, 'r', db, preview.shortfallMicro);
      // The takers owe what they parked: below 0, they can't buy.
      for (const a of takers) {
        expect(await balanceOf(a.id)).toBeLessThan(0n);
        await expect(trade(a.id, park.marketId, park.yes, 1_000_000n, MAX, null, db)).rejects.toMatchObject({
          code: 'account_in_debt',
        });
      }
      // Then the parked shares are sold back, which is allowed and repays the debt.
      for (const a of takers) {
        await trade(a.id, park.marketId, park.yes, -(await sharesOf(a.id, park.yes)), MAX, null, db);
      }

      expect((await wealth()) - before).toBeLessThanOrEqual(0n);
      expect(await totalBalance()).toBe(totalBefore);
      expect(await reconcileBalances(db)).toEqual([]);
    },
  );

  it('#16 review-132 item 1: in debt, an account can sell and be paid a settlement, which repay it, but not buy, open a market or send money', async () => {
    const { admin, creator, market } = await setUp();
    const gainer = await makeTrader('gainer');
    const pusher = await makeTrader('pusher');
    const elsewhere = await makeMarket(creator.id, 'elsewhere');
    await trade(gainer.id, market.marketId, market.yes, 100_000_000n, MAX, null, db);
    await trade(pusher.id, market.marketId, market.yes, 300_000_000n, MAX, null, db);
    await trade(gainer.id, market.marketId, market.yes, -100_000_000n, MAX, null, db);
    const held = await spendOn(gainer.id, elsewhere);
    const { shortfallMicro } = await previewVoid(market.marketId, admin.id, db);
    await voidIt(market.marketId, admin.id, 'r', db, shortfallMicro);
    const debt = await balanceOf(gainer.id);
    expect(debt).toBeLessThan(0n);

    const inDebt = { code: 'account_in_debt' };
    await expect(trade(gainer.id, elsewhere.marketId, elsewhere.no, 1_000_000n, MAX, null, db)).rejects.toMatchObject(
      inDebt,
    );
    await expect(
      createMarket(
        {
          challengeId: elsewhere.challenge.id,
          verifierId: elsewhere.verifier.id,
          creatorId: gainer.id,
          dueAt: new Date(Date.now() + 90 * DAY_MS),
        },
        db,
      ),
    ).rejects.toMatchObject(inDebt);

    await expect(
      sendTransfer({ fromAccountId: gainer.id, to: 'pusher', amountMicro: TRANSFER_MIN_MICRO }, db),
    ).rejects.toMatchObject(inDebt);

    // A sell pays in: it repays first.
    const sold = await trade(gainer.id, elsewhere.marketId, elsewhere.yes, -(held / 2n), -1n, null, db);
    expect(await balanceOf(gainer.id)).toBe(debt - sold.costMicro);
    // So does a settlement.
    const beforeSettling = await balanceOf(gainer.id);
    await resolve(elsewhere.marketId, 'yes', null, db);
    expect(await balanceOf(gainer.id)).toBe(beforeSettling + (held - held / 2n));
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it('#16 review-132 item 1: the confirm dialog’s preview lists every account it takes back from, with the amount and the debt', async () => {
    const { creator, market } = await setUp();
    const gainer = await makeTrader('gainer');
    const pusher = await makeTrader('pusher');
    await trade(gainer.id, market.marketId, market.yes, 100_000_000n, MAX, null, db);
    await trade(pusher.id, market.marketId, market.yes, 300_000_000n, MAX, null, db);
    await trade(gainer.id, market.marketId, market.yes, -100_000_000n, MAX, null, db);
    await spendOn(gainer.id, await makeMarket(creator.id, 'elsewhere'));
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const res = await api('GET', `/markets/${market.marketId}/void/preview`, { token: admin.token });
    expect(res.status).toBe(200);
    const body = res.body as { clawbacks: { handle: string; owedMicro: string; debtMicro: string }[] };
    expect(body.clawbacks).toHaveLength(1);
    expect(body.clawbacks[0].handle).toBe('gainer');
    expect(BigInt(body.clawbacks[0].debtMicro)).toBeGreaterThan(0n);
    expect(BigInt(body.clawbacks[0].owedMicro)).toBeGreaterThan(BigInt(body.clawbacks[0].debtMicro));
  });

  it('#16 review-132 item 4: one void pays out at most a cap, refused and flagged beyond it', async () => {
    const { admin, market } = await setUp();
    await withEnv({ VOID_MAX_PAYOUT_MICRO: String(market.collateralMicro - 1n) }, async () => {
      expect((await previewVoid(market.marketId, admin.id, db)).maxPayoutMicro).toBe(market.collateralMicro - 1n);
      await expect(voidIt(market.marketId, admin.id, 'too big', db)).rejects.toMatchObject({
        code: 'void_too_large',
      });
    });
    expect((await marketRow(market.marketId)).status).toBe('open');
    const [refused] = await db.select().from(marketAdminEvents).where(eq(marketAdminEvents.marketId, market.marketId));
    expect(refused).toMatchObject({ action: 'void_refused', reason: 'too big', maxShortfallMicro: 0n });
    await voidIt(market.marketId, admin.id, 'r', db);
  });

  it('#16 review-132 item 4: at most so many markets are voided in 24 hours', async () => {
    const { admin, creator, market } = await setUp();
    const second = await makeMarket(creator.id, 'second-challenge');
    const admin2 = await personWithToken('admin2', ['read', 'trade', 'admin']);
    await withEnv({ VOIDS_PER_DAY: '1' }, async () => {
      await voidIt(market.marketId, admin.id, 'r', db);
      await expect(voidIt(second.marketId, admin.id, 'r', db)).rejects.toMatchObject({ code: 'void_limit' });
      const res = await api('POST', `/markets/${second.marketId}/void`, {
        token: admin2.token,
        body: { reason: 'r' },
      });
      expect(res.status).toBe(429);
      expect(res.body).toMatchObject({ error: { code: 'void_limit' } });
    });
    expect((await marketRow(second.marketId)).status).toBe('open');
  });
});

describe('#16 review-132 item 2: a resume settles a known pass before anyone can trade', () => {
  async function passedWhilePaused() {
    const { admin, market } = await setUp();
    const prover = await makeTrader('prover');
    const { submission } = await createSubmission({
      marketId: market.marketId,
      accountId: prover.id,
      locator: locator(1),
    });
    await pause(market.marketId, admin.id, 'r', db);
    await decide(db, submission.id, { verdict: 'passed', reason: 'ok' });
    expect((await marketRow(market.marketId)).status).toBe('open');
    return { admin, market, submission };
  }

  it('#16 review-132 item 2: a trade waiting for the market while it is resumed is refused, the market resolved', async () => {
    const { admin, market } = await passedWhilePaused();
    const bot = await makeTrader('bot');
    const release = await holdMarket(market.marketId);
    const resumed = resume(market.marketId, admin.id, 'r', db);
    await lockWaiters(1);
    const traded = trade(bot.id, market.marketId, market.yes, 1_000_000n, MAX, null, db).catch((e: unknown) => e);
    await lockWaiters(2);
    await release();
    await resumed;
    expect(await traded).toMatchObject({ code: 'market_not_open' });
    expect((await marketRow(market.marketId)).status).toBe('resolved');
    expect(await balanceOf(bot.id)).toBe(STARTING_MICRO);
  });

  it('#16 review-132 item 2: if settling fails, the resume is undone: the market stays paused', async () => {
    const { admin, market } = await passedWhilePaused();
    await expect(
      resumeMarket(market.marketId, admin.id, 'r', db, {
        settle: async () => {
          throw new Error('induced');
        },
      }),
    ).rejects.toThrow('induced');
    expect(await marketRow(market.marketId)).toMatchObject({ status: 'open', pausedFor: 'admin' });
    await resume(market.marketId, admin.id, 'r', db);
    expect((await marketRow(market.marketId)).status).toBe('resolved');
  });

  it('#16 review-132 item 2: the cron settles an open market with a counted pass before its due date', async () => {
    const { market } = await setUp();
    const prover = await makeTrader('prover');
    const { submission } = await createSubmission({
      marketId: market.marketId,
      accountId: prover.id,
      locator: locator(1),
    });
    // A pass whose verdict didn't settle the market (as when settling failed).
    await db.update(submissions).set({ status: 'passed' }).where(eq(submissions.id, submission.id));
    expect((await marketRow(market.marketId)).status).toBe('open');
    expect(await settleDue(null, db)).toEqual([market.marketId]);
    expect(await marketRow(market.marketId)).toMatchObject({
      status: 'resolved',
      resolvedSubmissionId: submission.id,
    });
  });
});

describe('#16 review-132 item 3: no resume while blocked', () => {
  it.each(['verifier', 'challenge'] as const)(
    '#16 review-132 item 3: a market paused by hand isn’t resumed while its %s is blocked (409)',
    async (kind) => {
      const creator = await makeTrader('creator');
      const market = await makeMarket(creator.id);
      const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
      await pause(market.marketId, admin.account.id, 'by hand', db);
      const id = kind === 'verifier' ? market.verifier.id : market.challenge.id;
      await setBlock({ kind, id }, 'broken', admin.account.id, db);
      await expect(resume(market.marketId, admin.account.id, 'r', db)).rejects.toMatchObject({
        code: 'market_blocked',
        details: { blocked: kind, reason: 'broken' },
      });
      const res = await api('POST', `/markets/${market.marketId}/resume`, {
        token: admin.token,
        body: { reason: 'r' },
      });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: 'market_blocked' } });
      await expect(trade(creator.id, market.marketId, market.yes, 1_000_000n, MAX, null, db)).rejects.toMatchObject({
        code: 'market_paused',
      });
      // Unblocked, the pause by hand stays until an admin resumes it.
      await setBlock({ kind, id }, null, admin.account.id, db);
      expect((await marketRow(market.marketId)).pausedFor).toBe('admin');
      await resume(market.marketId, admin.account.id, 'r', db);
      expect((await marketRow(market.marketId)).pausedAt).toBeNull();
    },
  );
});

describe('#16 review-132 item 4: pauses by admins with a stake, and how far pauses move the due date', () => {
  it('#16 review-132 item 4: a pause or resume by an admin who holds a position is flagged', async () => {
    const { admin, market } = await setUp();
    const clean = await makeTrader('clean-admin');
    await trade(admin.id, market.marketId, market.yes, 1_000_000n, MAX, null, db);
    await pause(market.marketId, admin.id, 'mine', db);
    await resume(market.marketId, admin.id, 'mine', db);
    await pause(market.marketId, clean.id, 'not mine', db);
    const rows = await db
      .select()
      .from(marketAdminEvents)
      .where(eq(marketAdminEvents.marketId, market.marketId))
      .orderBy(asc(marketAdminEvents.id));
    expect(rows.map((r) => [r.action, r.actorId, r.actorHasStake])).toEqual([
      ['paused', admin.id, true],
      ['resumed', admin.id, true],
      ['paused', clean.id, false],
    ]);
    for (let i = 0; i < 100; i += 1) {
      const logged = await db.select().from(events).where(eq(events.kind, 'market.admin_stake_flagged'));
      if (logged.length >= 2) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const flagged = await db.select().from(events).where(eq(events.kind, 'market.admin_stake_flagged'));
    expect(flagged.map((e) => e.accountId)).toEqual([admin.id, admin.id]);
  });

  it('#16 review-132 item 4: resuming moves the due date out by at most 14 days over the market’s life', async () => {
    const { admin, market } = await setUp();
    const { dueAt } = await marketRow(market.marketId);
    await pause(market.marketId, admin.id, 'r', db);
    await db
      .update(markets)
      .set({ pausedAt: new Date(Date.now() - 20 * DAY_MS) })
      .where(eq(markets.id, market.marketId));
    await resume(market.marketId, admin.id, 'r', db);
    const once = await marketRow(market.marketId);
    expect(once.dueAt.getTime() - dueAt.getTime()).toBe(PAUSE_EXTENSION_MAX_MS);
    expect(once.pauseExtensionMs).toBe(PAUSE_EXTENSION_MAX_MS);
    // Used up: a second pause moves it no further.
    await pause(market.marketId, admin.id, 'r', db);
    await db
      .update(markets)
      .set({ pausedAt: new Date(Date.now() - DAY_MS) })
      .where(eq(markets.id, market.marketId));
    await resume(market.marketId, admin.id, 'r', db);
    expect((await marketRow(market.marketId)).dueAt).toEqual(once.dueAt);
  });
});

describe('#16 review-132, small points', () => {
  it('#16 review-132: a block that commits while a market is being opened refuses it', async () => {
    const creator = await makeTrader('creator');
    const market = await makeMarket(creator.id);
    const client = await getPool().connect();
    await client.query('begin');
    await client.query(`update challenges set blocked_reason = 'misformalised' where id = $1`, [market.challenge.id]);
    const opened = createMarket(
      {
        challengeId: market.challenge.id,
        verifierId: market.verifier.id,
        creatorId: creator.id,
        dueAt: new Date(Date.now() + 90 * DAY_MS),
      },
      db,
    ).catch((e: unknown) => e);
    await lockWaiters(1);
    await client.query('commit');
    client.release();
    expect(await opened).toMatchObject({ code: 'challenge_blocked' });
    const open = await db.select().from(markets).where(eq(markets.challengeId, market.challenge.id));
    expect(open).toHaveLength(1);
  });

  it('#16 review-132: the long-pause alarm goes off although the cron missed the minute a day was up', async () => {
    const { admin, market } = await setUp();
    await pause(market.marketId, admin.id, 'r', db);
    const { pausedAt } = await marketRow(market.marketId);
    const alarms = new MemoryAlarms();
    const late = new Date(pausedAt!.getTime() + DAY_MS + 10 * 60_000);
    expect(await alarmLongPauses(db, alarms, late)).toEqual([market.marketId]);
    expect((await marketRow(market.marketId)).pauseAlarmedAt).toEqual(late);
    // Two crons at once raise it once.
    const [a, b] = await Promise.all([alarmLongPauses(db, alarms, late), alarmLongPauses(db, alarms, late)]);
    expect([...a, ...b]).toEqual([]);
  });
});
