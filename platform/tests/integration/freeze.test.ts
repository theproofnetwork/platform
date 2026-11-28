/** Trading pauses while a submission that counts for a market is checked (issue #86), against a real Postgres. */
import { count, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { markets, orders, outcomes, submissions } from '@/db/schema';
import type { SubmissionLocator } from '@/lib/locators';
import { createMarket, quote, trade } from '@/server/engine';
import { createSubmission } from '@/server/submissions';
import { findMarket } from '@/server/views';
import { decide, type MadeUp } from '../../scripts/stand-in';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

const DAY = 86_400_000;
const SHARE = 1_000_000n;

let marketId: string;
let laterId: string;
let elsewhereId: string;
let prover: string;
let trader: string;

beforeEach(async () => {
  await resetDatabase();
  const verifier = await makeVerifier();
  const challenge = await makeChallenge('collatz', verifier.id);
  const other = await makeChallenge('goldbach', verifier.id);
  const creator = await makeTrader('creator');
  prover = (await makeTrader('prover')).id;
  trader = (await makeTrader('trader')).id;
  const open = (challengeId: string, days: number) =>
    createMarket({
      challengeId,
      verifierId: verifier.id,
      creatorId: creator.id,
      dueAt: new Date(Date.now() + days * DAY),
    });
  marketId = (await open(challenge.id, 30)).marketId;
  laterId = (await open(challenge.id, 60)).marketId;
  elsewhereId = (await open(other.id, 30)).marketId;
});

afterAll(closePool);

const locator = (n: number): SubmissionLocator => ({
  git: { repoUrl: 'https://github.com/example/solution', commit: String(n).padStart(40, '0') },
  params: { module: 'Solution' },
});
const submit = (n: number, accountId = prover) => createSubmission({ marketId, accountId, locator: locator(n) });
const yes = async (id: string) =>
  (await db.select().from(outcomes).where(eq(outcomes.marketId, id))).find((o) => o.label === 'yes')!.id;
const buy = async (id: string, accountId = trader) => trade(accountId, id, await yes(id), SHARE, 10n * SHARE);
const frozen = async (id: string) => (await findMarket(id))!.frozen;

describe('issue #86: frozen while a counted submission is checked', () => {
  it.each(['snapshotting', 'queued', 'verifying'] as const)(
    'issue #86 refuses trades and quotes while a counted submission is %s',
    async (status) => {
      const { id } = (await submit(1)).submission;
      await db.update(submissions).set({ status }).where(eq(submissions.id, id));
      for (const m of [marketId, laterId]) {
        await expect(buy(m)).rejects.toMatchObject({ code: 'market_frozen' });
        await expect(quote(m, await yes(m), SHARE, db)).rejects.toMatchObject({ code: 'market_frozen' });
        expect(await frozen(m)).toBe(true);
      }
      // Another challenge's market trades on.
      expect(await frozen(elsewhereId)).toBe(false);
      await expect(buy(elsewhereId)).resolves.toMatchObject({ replayed: false });
    },
  );

  it('issue #86 freezes from the moment the submission is stored, the submitter’s own trades too', async () => {
    await buy(marketId, prover);
    await submit(1);
    await expect(buy(marketId, prover)).rejects.toMatchObject({ code: 'market_frozen' });
  });

  it.each([
    { verdict: 'rejected', reason: 'sorry' },
    { verdict: 'couldnt_finish', reason: 'timeout' },
  ] satisfies MadeUp[])('issue #86 trading resumes once the run ends $verdict', async (verdict) => {
    const { id } = (await submit(1)).submission;
    await decide(db, id, verdict);
    expect(await frozen(marketId)).toBe(false);
    await expect(buy(marketId)).resolves.toMatchObject({ replayed: false });
    await expect(buy(laterId)).resolves.toMatchObject({ replayed: false });
  });

  it('issue #86 a stalled run unfreezes: it ended on our side and waits for operators', async () => {
    const { id } = (await submit(1)).submission;
    await db.update(submissions).set({ status: 'stalled' }).where(eq(submissions.id, id));
    await expect(buy(marketId)).resolves.toMatchObject({ replayed: false });
  });

  it('issue #86 a pass resolves the frozen markets YES', async () => {
    const { id } = (await submit(1)).submission;
    await decide(db, id, { verdict: 'passed', reason: 'ok' });
    const rows = await db
      .select()
      .from(markets)
      .where(inArray(markets.id, [marketId, laterId]));
    expect(rows.map((m) => [m.status, m.resolvedSubmissionId])).toEqual([
      ['resolved', id],
      ['resolved', id],
    ]);
    await expect(buy(marketId)).rejects.toMatchObject({ code: 'market_not_open' });
  });

  it('issue #86 stays frozen until the last submission being checked ends', async () => {
    const first = (await submit(1)).submission;
    const second = (await submit(2, trader)).submission;
    await decide(db, first.id, { verdict: 'rejected', reason: 'sorry' });
    expect(await frozen(marketId)).toBe(true);
    await decide(db, second.id, { verdict: 'rejected', reason: 'sorry' });
    expect(await frozen(marketId)).toBe(false);
  });

  it('issue #86 a frozen market still takes submissions', async () => {
    await submit(1);
    await expect(submit(2, trader)).resolves.toMatchObject({ created: true });
  });

  it('issue #86 storing a submission waits for a trade in flight on any market it counts for', async () => {
    // A trade in flight holds its market's lock from its check of the frozen state until it commits.
    let locked!: () => void;
    let release!: () => void;
    const hasLock = new Promise<void>((r) => (locked = r));
    const done = new Promise<void>((r) => (release = r));
    const inFlight = db.transaction(async (tx) => {
      await tx.select().from(markets).where(eq(markets.id, laterId)).for('update');
      locked();
      await done;
    });
    await hasLock;
    let stored = false;
    const storing = submit(1).then((s) => ((stored = true), s));
    await new Promise((r) => setTimeout(r, 500));
    expect(stored).toBe(false);
    expect(await db.select().from(submissions)).toEqual([]);
    release();
    await inFlight;
    await expect(storing).resolves.toMatchObject({ created: true });
    await expect(buy(laterId)).rejects.toMatchObject({ code: 'market_frozen' });
  });

  it('issue #86 trades racing a submission never deadlock, and none lands after it', async () => {
    const others = await Promise.all([1, 2, 3].map((n) => makeTrader(`racer${n}`)));
    const accounts = [prover, trader, ...others.map((a) => a.id)];
    const ids = [marketId, laterId];
    let after: number | null = null;
    const orderCount = async () =>
      (await db.select({ n: count() }).from(orders).where(inArray(orders.marketId, ids)))[0].n;
    const trades = Array.from({ length: 30 }, (_, i) => buy(ids[i % 2], accounts[i % accounts.length]));
    const stored = submit(1).then(async (s) => {
      after = await orderCount();
      return s;
    });
    const results = await Promise.allSettled([...trades.slice(0, 15), stored, ...trades.slice(15)]);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'market_frozen' });
    }
    expect(results[15].status).toBe('fulfilled');
    // Every trade that went through committed before the submission did.
    expect(await orderCount()).toBe(after);
    await expect(buy(marketId)).rejects.toMatchObject({ code: 'market_frozen' });
  });
});
