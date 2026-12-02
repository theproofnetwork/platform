/**
 * Issue #16: admins pause, resume and void markets. Against a real Postgres; verdicts are made up
 * (`scripts/stand-in.ts`).
 */
import { and, asc, eq, like } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { getPool } from '@/db';
import { events, ledgerEntries, marketAdminEvents, markets, positions, submissions } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import type { SubmissionLocator } from '@/lib/locators';
import { subjectOf } from '@/server/compute/submission';
import {
  createMarket,
  makerValueMicro,
  pauseMarket,
  quote,
  resolve,
  resumeMarket,
  trade,
  treasuryAccount,
  voidMarket,
  type Fill,
} from '@/server/engine';
import { reconcileBalances } from '@/server/ledger';
import { alarmLongPauses, pause, previewVoid, resume, setBlock, voidIt } from '@/server/market-admin';
import { MemoryAlarms } from '@/server/verification/alarms';
import { copySubmission, createSubmission, finishSnapshots } from '@/server/submissions';
import { settleDue } from '@/server/verification/outcome';
import { decide } from '../../scripts/stand-in';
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
/** A submission, copied now as the minute's `finishSnapshots` would: it is stored being copied (issue #144). */
async function submitNow(input: Parameters<typeof createSubmission>[0]) {
  const made = await createSubmission(input);
  return { ...made, submission: await copySubmission(made.submission.id) };
}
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
    const { submission, created } = await submitNow({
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
    expect([res.status, res.body.status]).toEqual([201, 'snapshotting']);
    await copySubmission(res.body.id);
    const held = await api('GET', `/submissions/${res.body.id}`, { token: prover.token });
    expect(held.body).toMatchObject({ status: 'queued', held: true });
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
    const { submission } = await submitNow({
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

  it('#16 a held submission takes a place among its account’s open runs', async () => {
    const { admin, market } = await setUp();
    const prover = await makeTrader('prover');
    await pause(market.marketId, admin.id, 'r', db);
    for (let n = 1; n <= 10; n += 1) {
      await submitNow({ marketId: market.marketId, accountId: prover.id, locator: locator(n) });
    }
    await expect(
      createSubmission({ marketId: market.marketId, accountId: prover.id, locator: locator(11) }),
    ).rejects.toMatchObject({ code: 'too_many_runs' });
  });

  it('#16 voiding ends the submissions it held, without a run', async () => {
    const { admin, market } = await setUp();
    const prover = await makeTrader('prover');
    await pause(market.marketId, admin.id, 'r', db);
    const { submission } = await submitNow({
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
    const { submission } = await submitNow({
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
    const { submission } = await submitNow({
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
    const { submission } = await submitNow({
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
    expect(await alarmLongPauses(db, alarms, at(2 * DAY_MS + 10_000))).toEqual([market.marketId]);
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
      },
    ]);
    expect(voided.creatorMicro).toBe(market.collateralMicro + netOf(fills, creator.id));

    // As if the market had never been: everyone has what they had before it.
    for (const a of [alice, bob, carol, dave]) expect(await balanceOf(a.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(maker)).toBe(0n);
    expect(await balanceOf((await treasuryAccount(db)).id)).toBe(0n);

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

  it('#16 the treasury pays what a gainer already spent, only once the admin accepted that shortfall', async () => {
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
      { accountId: gainer.id, handle: 'gainer', owedMicro: gain, collectedMicro: left },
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
    // Every refund is whole, the creator's collateral too; the treasury pays what the gainer kept.
    expect(await balanceOf(honest.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(gainer.id)).toBe(0n);
    expect(await balanceOf((await treasuryAccount(db)).id)).toBe(-(gain - left));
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
    const { submission } = await submitNow({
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
    const { submission } = await submitNow({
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
