/** What a verdict does to a market (F-005), against a real Postgres. Verdicts are made up (`scripts/stand-in.ts`). */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPool } from '@/db';
import { marketHolds, markets, outcomes, submissions, verificationEvidence } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import type { SubmissionLocator } from '@/lib/locators';
import { createMarket } from '@/server/engine';
import { askForMarket } from '@/server/pending-markets';
import type { Mail } from '@/server/mail';
import { copySubmission, createSubmission } from '@/server/submissions';
import { MemoryAlarms, OperatorAlarms, type Alarm, type Alarms } from '@/server/verification/alarms';
import { afterVerdict, settleDue, settleMarket } from '@/server/verification/outcome';
import { ANONYMOUS, EVERY_SUBMISSION, findEvidence, findMarket, findSubmission } from '@/server/views';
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
const labelOf = async (id: string) => {
  const [m] = await db.select().from(markets).where(eq(markets.id, id));
  const [won] = await db.select().from(outcomes).where(eq(outcomes.id, m.resolvedOutcomeId!));
  return won.label;
};

/** Another market on the same challenge and verifier, due at `dueAt`. */
async function secondMarket(dueAt: Date): Promise<string> {
  const [first] = await db.select().from(markets).where(eq(markets.id, marketId));
  const creator = await makeTrader(`creator-${dueAt.getTime()}`);
  const { marketId: id } = await createMarket({
    challengeId: first.challengeId,
    verifierId: first.verifierId,
    creatorId: creator.id,
    dueAt,
  });
  return id;
}

/** Alarms whose first `failures` deliveries fail, as a mail service that is down. */
class FailingAlarms implements Alarms {
  readonly raised: Alarm[] = [];
  constructor(private failures: number) {}
  async raise(alarm: Alarm): Promise<void> {
    if (this.failures-- > 0) throw new Error('mail is down');
    this.raised.push(alarm);
  }
}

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

describe('a solved challenge takes no new markets', () => {
  const later = () => new Date(Date.now() + 90 * 86_400_000);

  it('refuses a market, opened at once or kept pending, once a submission on its challenge has passed', async () => {
    const { id } = (await submit(1)).submission;
    await decide(db, id, passed);
    const [first] = await db.select().from(markets).where(eq(markets.id, marketId));
    const creator = await makeTrader('late-creator');
    await expect(
      createMarket({
        challengeId: first.challengeId,
        verifierId: first.verifierId,
        creatorId: creator.id,
        dueAt: later(),
      }),
    ).rejects.toMatchObject({ code: 'challenge_solved', details: { submissionId: id } });
    const challenge = { id: first.challengeId } as Parameters<typeof askForMarket>[0]['challenge'];
    const verifier = { id: first.verifierId } as Parameters<typeof askForMarket>[0]['verifier'];
    await expect(askForMarket({ creatorId: creator.id, challenge, verifier, dueAt: later() })).rejects.toMatchObject({
      code: 'challenge_solved',
    });
    expect(await db.select().from(markets).where(eq(markets.createdBy, creator.id))).toEqual([]);
  });

  it('still takes markets while its submissions are rejected or pending', async () => {
    await decide(db, (await submit(1)).submission.id, rejected);
    await submit(2);
    await expect(secondMarket(later())).resolves.toEqual(expect.any(String));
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
    // A kind of its own, not #109's `market_held` (a stalled submission holds a market).
    expect(alarms.raised).toEqual([{ kind: 'resubmit_hold', marketId, submissionId: id, message: expect.any(String) }]);
    const { message } = alarms.raised[0];
    expect(message).toContain(`http://test.local/api/v1/markets/${marketId}`);
    expect(message).toContain(`http://test.local/submissions/${id}`);
    // Ids and links, nothing about who submitted it.
    expect(message).not.toContain('prover');
    expect(message).not.toContain('example/solution');
    expect(await db.select().from(marketHolds)).toEqual([
      { marketId, submissionId: id, createdAt: expect.any(Date), notifiedAt: expect.any(Date) },
    ]);
  });

  it('review of PR #119 3: a mail that fails is tried again, and only one that went out counts as told', async () => {
    const { id } = (await submit(1)).submission;
    await decide(db, id, couldntFinish);
    await expire();
    const failing = new FailingAlarms(1);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await settleDue(null, db, new Date(), failing)).toEqual([]);
    } finally {
      logged.mockRestore();
    }
    expect(failing.raised).toEqual([]);
    expect(await db.select().from(marketHolds)).toMatchObject([{ marketId, notifiedAt: null }]);
    // The next pass (the cron's minute) tries again.
    await settleDue(null, db, new Date(), failing);
    expect(failing.raised).toMatchObject([{ kind: 'resubmit_hold', marketId }]);
    const [told] = await db.select().from(marketHolds);
    expect(told.notifiedAt).toBeInstanceOf(Date);
    await settleDue(null, db, new Date(), failing);
    expect(failing.raised).toHaveLength(1);
  });

  it('review of PR #119 3: one mail per pass, however many markets start to wait', async () => {
    const second = await secondMarket(new Date(Date.now() + 60 * 86_400_000));
    const { id } = (await submit(1)).submission;
    await decide(db, id, couldntFinish);
    // Both due now, after the submission was made.
    const now = Date.now();
    await db
      .update(markets)
      .set({ dueAt: new Date(now - 1) })
      .where(eq(markets.id, marketId));
    await db
      .update(markets)
      .set({ dueAt: new Date(now) })
      .where(eq(markets.id, second));
    const alarms = new MemoryAlarms();
    expect(await settleDue(null, db, new Date(), alarms)).toEqual([]);
    expect(alarms.raised).toHaveLength(1);
    const [digest] = alarms.raised;
    expect(digest.kind).toBe('resubmit_hold');
    expect(digest.marketId).toBeUndefined();
    expect(digest.message).toContain(`/api/v1/markets/${marketId}`);
    expect(digest.message).toContain(`/api/v1/markets/${second}`);
    expect(digest.message).toMatch(/^2 markets are past their due date/);
    expect((await db.select().from(marketHolds)).map((h) => h.notifiedAt)).toEqual([
      expect.any(Date),
      expect.any(Date),
    ]);
  });

  it('review of PR #119 3: the operators’ alarm fails only when no mail went out', async () => {
    const send = vi.fn<(mail: Mail) => Promise<void>>();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const alarm = { kind: 'resubmit_hold' as const, message: 'm' };
      send.mockRejectedValue(new Error('down'));
      const both = new OperatorAlarms(['a@example.org', 'b@example.org'], 'http://test.local', send);
      await expect(both.raise(alarm, { mustDeliver: true })).rejects.toThrow('no mail went out');
      // Without `mustDeliver` a failed mail never stops anything.
      await expect(both.raise(alarm)).resolves.toBeUndefined();
      send.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(undefined);
      await expect(both.raise(alarm, { mustDeliver: true })).resolves.toBeUndefined();
    } finally {
      logged.mockRestore();
    }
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

describe('review of PR #119: a pass of code submitted in time', () => {
  const DAY = 86_400_000;

  /** The prover's submission, made in time, couldn't finish; another account then submits the same code to a later market. */
  async function copiedLater() {
    const first = (await submit(1)).submission;
    await expire();
    await decide(db, first.id, couldntFinish);
    const later = await secondMarket(new Date(Date.now() + 30 * DAY));
    const copycat = (await makeTrader('copycat')).id;
    const copy = (await createSubmission({ marketId: later, accountId: copycat, locator: locator(1) })).submission;
    expect(copy.countsAt.getTime()).toBeGreaterThan((await market()).dueAt.getTime());
    return { first, later, copy };
  }

  it('review of PR #119 1: someone else’s later copy that passes resolves YES, recording the prover’s submission', async () => {
    const { first, later, copy } = await copiedLater();
    await decide(db, copy.id, passed);
    expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: first.id });
    expect(await labelOf(marketId)).toBe('yes');
    // The later market records the pass itself.
    const [l] = await db.select().from(markets).where(eq(markets.id, later));
    expect(l).toMatchObject({ status: 'resolved', resolvedSubmissionId: copy.id });
    expect(await labelOf(later)).toBe('yes');
    // The market's solution is public (#144 shows only passed ones otherwise): its code passed anyway.
    expect(await findSubmission(first.id, ANONYMOUS)).toMatchObject({ id: first.id, status: 'couldnt_finish' });
  });

  it('review of PR #119 1: a couldn’t finish that solved no market stays private', async () => {
    const { first } = await copiedLater();
    expect(await findSubmission(first.id, ANONYMOUS)).toBeNull();
  });

  it('review of PR #119 1: settling the due market counts it too', async () => {
    const { first, copy } = await copiedLater();
    // The pass is stored, but nothing has acted on it yet.
    await db
      .update(submissions)
      .set({ status: 'passed', reason: 'ok', decidedAt: new Date() })
      .where(eq(submissions.id, copy.id));
    expect(await settleDue(null, db)).toEqual([marketId]);
    expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: first.id });
    expect(await labelOf(marketId)).toBe('yes');
  });

  it('review of PR #119 1: a later copy that is rejected still ends the wait: NO', async () => {
    const { copy } = await copiedLater();
    await decide(db, copy.id, rejected);
    expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: null });
    expect(await labelOf(marketId)).toBe('no');
  });

  it('review of PR #119 4: a pass that lands while a due market settles never resolves it NO', async () => {
    const [{ verifierId }] = await db.select().from(markets).where(eq(markets.id, marketId));
    for (let round = 0; round < 20; round++) {
      const challenge = await makeChallenge(`race-${round}`, verifierId);
      const creator = await makeTrader(`race-creator-${round}`);
      const { marketId: id } = await createMarket({
        challengeId: challenge.id,
        verifierId,
        creatorId: creator.id,
        dueAt: new Date(Date.now() + DAY),
      });
      const prover = await makeTrader(`race-prover-${round}`);
      const { submission } = await createSubmission({ marketId: id, accountId: prover.id, locator: locator(round) });
      await db.update(markets).set({ dueAt: new Date() }).where(eq(markets.id, id));
      const settling = (async () => {
        for (let i = 0; i < 4; i++) await settleDue(null, db);
      })();
      const verdict = (async () => {
        const [row] = await db
          .update(submissions)
          .set({ status: 'passed', reason: 'ok', decidedAt: new Date() })
          .where(eq(submissions.id, submission.id))
          .returning();
        await afterVerdict(row, db);
      })();
      await Promise.all([settling, verdict]);
      expect(await labelOf(id), `round ${round}`).toBe('yes');
    }
  });
});

/** Waits until `n` backends of this database wait for a lock. */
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

/** Takes a lock with `query` in a transaction of its own, and holds it until `release` is called (once or more). */
async function hold(query: string, params: unknown[]): Promise<() => Promise<void>> {
  const client = await getPool().connect();
  await client.query('begin');
  await client.query(query, params);
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await client.query('commit');
    } finally {
      client.release();
    }
  };
}

describe('issue #205: a submission made just before the due date, while the market settles', () => {
  /** The market falls due a minute from now; settling at `after` is past it. */
  async function dueSoon(): Promise<Date> {
    const dueAt = new Date(Date.now() + 60_000);
    await db.update(markets).set({ dueAt }).where(eq(markets.id, marketId));
    return new Date(dueAt.getTime() + 1_000);
  }

  it('F-205-AC1 one that is being stored when settlement starts is counted: the market waits for its verdict', async () => {
    const after = await dueSoon();
    // The submission stops in its transaction, after it has taken its market's lock: its account's is held.
    const release = await hold('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`snapshotting:${accountId}`]);
    let settling: Promise<string[]> | undefined;
    try {
      const submitting = createSubmission({ marketId, accountId, locator: locator(1) });
      await lockWaiters(1);
      settling = settleDue(null, db, after);
      await lockWaiters(2);
      await release();
      const { submission, created } = await submitting;
      expect(created).toBe(true);
      expect(await settling).toEqual([]);
      expect(await market()).toMatchObject({ status: 'open' });
      await copySubmission(submission.id);
      await decide(db, submission.id, passed);
      expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: submission.id });
    } finally {
      await release();
      await settling?.catch(() => {});
    }
  });

  it('F-205-AC2 one that reaches the market while it settles is refused once it is settled, not dropped', async () => {
    const after = await dueSoon();
    const [{ createdBy }] = await db.select().from(markets).where(eq(markets.id, marketId));
    // Settlement stops after it decided NO under the market's lock: it waits for the creator's account.
    const release = await hold('select 1 from accounts where id = $1 for update', [createdBy]);
    let submitting: Promise<unknown> | undefined;
    try {
      const settling = settleDue(null, db, after);
      await lockWaiters(1);
      submitting = createSubmission({ marketId, accountId, locator: locator(1) }).catch((err: unknown) => err);
      await lockWaiters(2);
      await release();
      expect(await settling).toEqual([marketId]);
      expect(await submitting).toMatchObject({ code: 'market_not_open' });
    } finally {
      await release();
      await submitting;
    }
    expect(await labelOf(marketId)).toBe('no');
    expect(await db.select().from(submissions)).toEqual([]);
    // And once it is settled, at once.
    await expect(createSubmission({ marketId, accountId, locator: locator(2) })).rejects.toMatchObject({
      code: 'market_not_open',
    });
  });

  it('F-205-AC1 another market on its pair that it counts for waits for it too', async () => {
    const after = await dueSoon();
    const other = await secondMarket(new Date(after.getTime() - 500));
    const release = await hold('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`snapshotting:${accountId}`]);
    let settling: Promise<boolean> | undefined;
    try {
      const submitting = createSubmission({ marketId, accountId, locator: locator(1) });
      await lockWaiters(1);
      settling = settleMarket(other, db, after);
      await lockWaiters(2);
      await release();
      await submitting;
      expect(await settling).toBe(false);
    } finally {
      await release();
      await settling?.catch(() => {});
    }
    const [still] = await db.select().from(markets).where(eq(markets.id, other));
    expect(still.status).toBe('open');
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
