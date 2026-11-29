/** What a verdict does to a market (F-005), against a real Postgres. Verdicts are made up (`scripts/stand-in.ts`). */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { marketHolds, markets, outcomes, submissions, verificationEvidence } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import type { SubmissionLocator } from '@/lib/locators';
import { createMarket } from '@/server/engine';
import { copySubmission, createSubmission } from '@/server/submissions';
import { MemoryAlarms } from '@/server/verification/alarms';
import { settleDue } from '@/server/verification/outcome';
import { EVERY_SUBMISSION, findEvidence, findMarket } from '@/server/views';
import { decide, type MadeUp } from '../../scripts/stand-in';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

const passed: MadeUp = { verdict: 'passed', reason: 'ok' };
const rejected: MadeUp = { verdict: 'rejected', reason: 'sorry' };
const couldntFinish: MadeUp = { verdict: 'couldnt_finish', reason: 'timeout' };

let marketId: string;
let accountId: string;

beforeEach(async () => {
  await resetDatabase();
  const verifier = await makeVerifier();
  const challenge = await makeChallenge('collatz', verifier.id);
  const creator = await makeTrader('creator');
  accountId = (await makeTrader('prover')).id;
  const market = await createMarket({
    challengeId: challenge.id,
    verifierId: verifier.id,
    creatorId: creator.id,
    dueAt: new Date(Date.now() + 30 * 86_400_000),
  });
  marketId = market.marketId;
});

afterAll(closePool);

const locator = (n: number): SubmissionLocator => ({
  git: { repoUrl: 'https://github.com/example/solution', commit: String(n).padStart(40, '0') },
  params: { module: 'Solution' },
});
/** Copied now, as the minute's `finishSnapshots` would: a submission is stored being copied (issue #144). */
const submit = async (n: number) => {
  const made = await createSubmission({ marketId, accountId, locator: locator(n) });
  return { ...made, submission: await copySubmission(made.submission.id) };
};
const row = async (id: string) => (await db.select().from(submissions).where(eq(submissions.id, id)))[0];
const market = async () => (await db.select().from(markets).where(eq(markets.id, marketId)))[0];
const expire = () => db.update(markets).set({ dueAt: new Date() }).where(eq(markets.id, marketId));

describe('F-005-AC2: the same submission again', () => {
  it.each([passed, rejected])('F-005-AC2 reuses a stored $verdict verdict without a run', async (verdict) => {
    const first = await submit(1);
    await decide(db, first.submission.id, verdict);
    const again = await submit(1);
    expect(again.created).toBe(false);
    expect(again.submission).toMatchObject({ id: first.submission.id, status: verdict.verdict });
    expect(await db.select().from(runs)).toHaveLength(1);
  });

  it('F-005-AC2 starts a new run after couldnt_finish', async () => {
    const first = await submit(1);
    await decide(db, first.submission.id, { verdict: 'couldnt_finish', reason: 'timeout' });
    const again = await submit(1);
    expect(again.created).toBe(true);
    expect(again.submission.status).toBe('queued');
    expect(await db.select().from(runs)).toHaveLength(2);
  });
});

describe('F-005-AC6: evidence', () => {
  it('F-005-AC6 publishes a verdict at a permanent URL', async () => {
    const { id } = (await submit(1)).submission;
    expect(await findEvidence(id, EVERY_SUBMISSION)).toBeNull();
    await decide(db, id, passed);
    expect((await row(id)).evidenceUrl).toBe(`http://test.local/api/v1/submissions/${id}/evidence`);
    expect(await findEvidence(id, EVERY_SUBMISSION)).toMatchObject({ submissionId: id, verdict: 'passed' });
  });

  it('F-005-AC6 the evidence is written once and never replaced', async () => {
    const { id } = (await submit(1)).submission;
    await decide(db, id, rejected);
    const forged = { submissionId: id, verdict: 'passed', reason: 'ok', message: 'forged', runs: [] };
    await expect(db.insert(verificationEvidence).values({ ...forged, decidedAt: new Date() })).rejects.toThrow();
    expect((await findEvidence(id, EVERY_SUBMISSION))!.verdict).toBe('rejected');
  });
});

describe('F-005-AC8: what can’t be a submission', () => {
  const git = locator(1).git;
  it.each([
    ['an http repository', { ...locator(1), git: { ...git, repoUrl: 'http://github.com/x/y' } }],
    ['shell characters in a module name', { ...locator(1), params: { module: 'Solution;rm -rf /' } }],
    ['a short commit id', { ...locator(1), git: { ...git, commit: 'abc123' } }],
    ['a query string in the URL', { ...locator(1), git: { ...git, repoUrl: 'https://github.com/x/y?ref=1' } }],
  ])('F-005-AC8 refuses %s before it is queued', async (_name, bad) => {
    await expect(createSubmission({ marketId, accountId, locator: bad })).rejects.toMatchObject({ status: 422 });
    expect(await db.select().from(submissions)).toEqual([]);
  });
});

describe('the outcome of a market', () => {
  it('is YES with the first submission that passes', async () => {
    const { id } = (await submit(1)).submission;
    await decide(db, id, passed);
    expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: id });
  });

  it('is NO when nobody submitted a proof by the due date', async () => {
    expect(await settleDue(null, db)).toEqual([]);
    await expire();
    expect(await settleDue(null, db)).toEqual([marketId]);
    const m = await market();
    expect(m).toMatchObject({ status: 'resolved', resolvedSubmissionId: null });
    const [won] = await db.select().from(outcomes).where(eq(outcomes.id, m.resolvedOutcomeId!));
    expect(won.label).toBe('no');
  });

  it('is NO when every submission made in time was rejected', async () => {
    await decide(db, (await submit(1)).submission.id, rejected);
    expect((await market()).status).toBe('open');
    await expire();
    expect(await settleDue(null, db)).toEqual([marketId]);
  });

  it('waits for a submission made in time', async () => {
    const { id } = (await submit(1)).submission;
    await expire();
    expect(await settleDue(null, db)).toEqual([]);
    await decide(db, id, rejected);
    expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: null });
  });

  it('F-005-AC4 a stalled submission holds its market open past the due date', async () => {
    const { id } = (await submit(1)).submission;
    await db.update(submissions).set({ status: 'stalled' }).where(eq(submissions.id, id));
    await expire();
    expect(await settleDue(null, db)).toEqual([]);
  });
});

describe('issue #85: a couldn’t finish holds the market', () => {
  const DAY = 86_400_000;
  const HOUR = 3_600_000;
  // Decided on PR #119.
  const WINDOW = 2 * DAY;
  const later = (ms: number) => new Date(Date.now() + ms);
  const label = async () => {
    const m = await market();
    const [won] = await db.select().from(outcomes).where(eq(outcomes.id, m.resolvedOutcomeId!));
    return won.label;
  };

  it('issue #85 a due market with a couldnt_finish submission made in time stays open, and says until when', async () => {
    const { id } = (await submit(1)).submission;
    await expire();
    await decide(db, id, couldntFinish);
    expect(await settleDue(null, db)).toEqual([]);
    expect(await settleDue(null, db, later(WINDOW - HOUR))).toEqual([]);
    expect((await market()).status).toBe('open');
    const { decidedAt } = await row(id);
    expect((await findMarket(marketId))!.resubmitUntil).toEqual(new Date(decidedAt!.getTime() + WINDOW));
  });

  it('issue #85 a resubmission after the due date, within 2 days, counts and can resolve YES', async () => {
    const first = (await submit(1)).submission;
    await expire();
    await decide(db, first.id, couldntFinish);
    const again = await createSubmission({ marketId, accountId, locator: locator(1), now: later(DAY) });
    expect(again.created).toBe(true);
    expect(again.submission.countsAt).toEqual(first.createdAt);
    expect(await settleDue(null, db, later(3 * DAY))).toEqual([]);
    await decide(db, again.submission.id, passed);
    expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: again.submission.id });
    expect(await label()).toBe('yes');
  });

  it('issue #85 after 2 days it counts as not verified: NO', async () => {
    const { id } = (await submit(1)).submission;
    await expire();
    await decide(db, id, couldntFinish);
    const { decidedAt } = await row(id);
    expect(await settleDue(null, db, new Date(decidedAt!.getTime() + WINDOW - 1_000))).toEqual([]);
    expect(await settleDue(null, db, new Date(decidedAt!.getTime() + WINDOW + 1_000))).toEqual([marketId]);
    expect(await label()).toBe('no');
    expect((await findMarket(marketId))!.resubmitUntil).toBeNull();
  });

  it('issue #85 after 2 days the same code past the due date is refused', async () => {
    const { id } = (await submit(1)).submission;
    await expire();
    await decide(db, id, couldntFinish);
    const late = createSubmission({ marketId, accountId, locator: locator(1), now: later(WINDOW + 60_000) });
    await expect(late).rejects.toMatchObject({ code: 'market_closed' });
  });

  it('issue #85 only its submitter may submit it again past the due date', async () => {
    const { id } = (await submit(1)).submission;
    await expire();
    await decide(db, id, couldntFinish);
    const other = (await makeTrader('copycat')).id;
    await expect(createSubmission({ marketId, accountId: other, locator: locator(1) })).rejects.toMatchObject({
      code: 'market_closed',
    });
    await expect(submit(2)).rejects.toMatchObject({ code: 'market_closed' });
  });

  it('issue #85 a rejected submission does not hold the market', async () => {
    const { id } = (await submit(1)).submission;
    await expire();
    await decide(db, id, rejected);
    expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: null });
  });

  it('issue #85 a couldnt_finish whose code was rejected when submitted again holds no longer', async () => {
    const first = (await submit(1)).submission;
    await expire();
    await decide(db, first.id, couldntFinish);
    const again = await createSubmission({ marketId, accountId, locator: locator(1) });
    await decide(db, again.submission.id, rejected);
    expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: null });
  });

  it('issue #85 R4N-02: a challenge whose submissions never finish cannot win NO for its creator quickly', async () => {
    // The creator holds NO; every honest attempt ends couldn't finish, before and after the due date.
    const first = (await submit(1)).submission;
    await decide(db, first.id, couldntFinish);
    await expire();
    expect(await settleDue(null, db)).toEqual([]);
    const { decidedAt } = await row(first.id);
    // Submitted again late: it holds while it runs; when it can't finish either, it doesn't start a new wait.
    const again = await createSubmission({ marketId, accountId, locator: locator(1), now: later(WINDOW - 2 * HOUR) });
    expect(await settleDue(null, db, later(WINDOW - HOUR))).toEqual([]);
    await decide(db, again.submission.id, couldntFinish);
    expect(await settleDue(null, db, later(WINDOW - HOUR))).toEqual([]);
    expect(await settleDue(null, db, new Date(decidedAt!.getTime() + WINDOW + 1_000))).toEqual([marketId]);
    expect(await label()).toBe('no');
  });
});

describe('issue #85: admins hear when a market starts to wait', () => {
  it('issue #85 a held market raises one alarm with its market and submission, and is recorded', async () => {
    const { id } = (await submit(1)).submission;
    await decide(db, id, couldntFinish);
    await expire();
    const alarms = new MemoryAlarms();
    expect(await settleDue(null, db, new Date(), alarms)).toEqual([]);
    expect(await settleDue(null, db, new Date(), alarms)).toEqual([]);
    expect(alarms.raised).toEqual([{ kind: 'market_held', marketId, submissionId: id, message: expect.any(String) }]);
    const { message } = alarms.raised[0];
    expect(message).toContain(`http://test.local/api/v1/markets/${marketId}`);
    expect(message).toContain(`http://test.local/submissions/${id}`);
    // Ids and links, nothing about who submitted it.
    expect(message).not.toContain('prover');
    expect(message).not.toContain('example/solution');
    expect(await db.select().from(marketHolds)).toEqual([{ marketId, submissionId: id, createdAt: expect.any(Date) }]);
  });

  it('issue #85 a result past the due date tells admins at once, from the outbox', async () => {
    const { id } = (await submit(1)).submission;
    await expire();
    // `decide` acts on the outbox as the web Worker does, with alarms.
    await decide(db, id, couldntFinish);
    expect(await db.select().from(marketHolds)).toMatchObject([{ marketId, submissionId: id }]);
    const alarms = new MemoryAlarms();
    await settleDue(null, db, new Date(), alarms);
    expect(alarms.raised).toEqual([]);
  });

  it('issue #85 a market that resolves NO without waiting raises nothing', async () => {
    await decide(db, (await submit(1)).submission.id, rejected);
    await expire();
    const alarms = new MemoryAlarms();
    expect(await settleDue(null, db, new Date(), alarms)).toEqual([marketId]);
    expect(alarms.raised).toEqual([]);
    expect(await db.select().from(marketHolds)).toEqual([]);
  });
});

describe('issue #87: settling due markets', () => {
  /** A second market on the same pair, made unsettleable: it has no NO outcome, so `resolve` throws. */
  async function brokenMarket(dueAt: Date): Promise<string> {
    const [first] = await db.select().from(markets).where(eq(markets.id, marketId));
    const creator = await makeTrader('second creator');
    const { marketId: id } = await createMarket({
      challengeId: first.challengeId,
      verifierId: first.verifierId,
      creatorId: creator.id,
      dueAt: new Date(Date.now() + 86_400_000),
    });
    await db
      .update(outcomes)
      .set({ label: 'broken' })
      .where(and(eq(outcomes.marketId, id), eq(outcomes.label, 'no')));
    await db.update(markets).set({ dueAt }).where(eq(markets.id, id));
    return id;
  }

  it('issue #87 a market that fails to resolve does not stop the others', async () => {
    const now = new Date();
    // Older, so it comes first.
    const broken = await brokenMarket(new Date(now.getTime() - 1_000));
    await db.update(markets).set({ dueAt: now }).where(eq(markets.id, marketId));
    const alarms = new MemoryAlarms();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await settleDue(null, db, now, alarms)).toEqual([marketId]);
      expect(logged.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
        expect.objectContaining({ level: 'error', msg: 'market not settled', marketId: broken }),
      );
    } finally {
      logged.mockRestore();
    }
    expect((await market()).status).toBe('resolved');
    const [still] = await db.select().from(markets).where(eq(markets.id, broken));
    expect(still.status).toBe('open');
    expect(alarms.raised).toEqual([expect.objectContaining({ kind: 'settle_failed', marketId: broken })]);
  });

  it('issue #87 a market that keeps failing is reported once an hour, not every minute', async () => {
    const dueAt = new Date(Date.now() - 1_000);
    const broken = await brokenMarket(dueAt);
    const alarms = new MemoryAlarms();
    const at = (minutes: number) => new Date(dueAt.getTime() + minutes * 60_000 + 5_000);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const minute of [0, 1, 2, 59, 60, 61]) await settleDue(null, db, at(minute), alarms);
    } finally {
      logged.mockRestore();
    }
    expect(alarms.raised.map((a) => a.marketId)).toEqual([broken, broken]);
  });
});
