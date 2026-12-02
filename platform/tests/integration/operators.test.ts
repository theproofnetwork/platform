/** What operators do about a stalled submission and a failed image (issue #109), against a real Postgres. */
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { markets, outcomes, submissions, verifiers } from '@/db/schema';
import { images, jobs, runs } from '@/db/verify-schema';
import type { SubmissionLocator } from '@/lib/locators';
import { openApiDocument } from '@/server/api/openapi';
import { subjectOf } from '@/server/compute/submission';
import { createMarket } from '@/server/engine';
import { warnOfHeld } from '@/server/operators';
import { copySubmission, createSubmission } from '@/server/submissions';
import { MemoryAlarms } from '@/server/verification/alarms';
import { settleDue } from '@/server/verification/outcome';
import { decide } from '../../scripts/stand-in';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

let marketId: string;
let submissionId: string;
let admin: string;
let trader: string;
let proverId: string;

const locator: SubmissionLocator = {
  git: { repoUrl: 'https://github.com/example/solution', commit: '7'.repeat(40) },
  params: { module: 'Solution' },
};

/** As the queue leaves it after the last retry: its run and jobs stalled, the submission too. */
async function stall(id: string) {
  const [run] = await db
    .select()
    .from(runs)
    .where(eq(runs.subject, subjectOf(id)));
  await db.update(jobs).set({ status: 'stalled' }).where(eq(jobs.runId, run.id));
  await db.update(runs).set({ status: 'stalled', endedAt: new Date() }).where(eq(runs.id, run.id));
  await db
    .update(submissions)
    .set({ status: 'stalled', stalledReason: 'retries_exhausted' })
    .where(eq(submissions.id, id));
}

beforeEach(async () => {
  await resetDatabase();
  const verifier = await makeVerifier();
  const challenge = await makeChallenge('collatz', verifier.id);
  const creator = await makeTrader('creator');
  const prover = await makeTrader('prover');
  proverId = prover.id;
  ({ marketId } = await createMarket({
    challengeId: challenge.id,
    verifierId: verifier.id,
    creatorId: creator.id,
    dueAt: new Date(Date.now() + 30 * 86_400_000),
  }));
  submissionId = (await createSubmission({ marketId, accountId: prover.id, locator })).submission.id;
  await copySubmission(submissionId);
  await stall(submissionId);
  admin = (await personWithToken('admin', ['read', 'trade', 'admin'])).token;
  trader = (await personWithToken('trader')).token;
}, 60_000);

afterAll(closePool);

const post = (path: string, token: string) => api('POST', path, { token });
const row = async () => (await db.select().from(submissions).where(eq(submissions.id, submissionId)))[0];
const market = async () => (await db.select().from(markets).where(eq(markets.id, marketId)))[0];
/** Just after the submission was made, so it counts, and already past. */
const justAfter = async () => new Date((await row()).createdAt.getTime() + 1);
const pastDue = async () =>
  db
    .update(markets)
    .set({ dueAt: await justAfter() })
    .where(eq(markets.id, marketId));
const wonBy = async () => {
  const m = await market();
  const [won] = await db.select().from(outcomes).where(eq(outcomes.id, m.resolvedOutcomeId!));
  return won.label;
};

describe('retrying a stalled submission (issue #109)', () => {
  it('issue #109 puts it back in the queue with a new run, which can then pass', async () => {
    const res = await post(`/submissions/${submissionId}/retry`, admin);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: submissionId, status: 'queued' });
    expect(await row()).toMatchObject({ status: 'queued', stalledReason: null });
    const all = await db.select().from(runs).orderBy(asc(runs.createdAt));
    expect(all.map((r) => [r.subject, r.status])).toEqual([
      [subjectOf(submissionId), 'stalled'],
      [`${subjectOf(submissionId)}:1`, 'running'],
    ]);
    await decide(db, submissionId, { verdict: 'passed', reason: 'ok' });
    expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: submissionId });
  });

  it('issue #109 works past the due date, for the market the submission holds', async () => {
    await pastDue();
    expect(await settleDue(null, db)).toEqual([]);
    expect((await post(`/submissions/${submissionId}/retry`, admin)).status).toBe(200);
    await decide(db, submissionId, { verdict: 'rejected', reason: 'sorry' });
    expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: null });
    expect(await wonBy()).toBe('no');
  });

  it('issue #109 can be retried again after a second stall', async () => {
    expect((await post(`/submissions/${submissionId}/retry`, admin)).status).toBe(200);
    const [second] = await db
      .select()
      .from(runs)
      .where(eq(runs.subject, `${subjectOf(submissionId)}:1`));
    await db.update(runs).set({ status: 'stalled' }).where(eq(runs.id, second.id));
    await db.update(submissions).set({ status: 'stalled' }).where(eq(submissions.id, submissionId));
    expect((await post(`/submissions/${submissionId}/retry`, admin)).status).toBe(200);
    expect(
      await db
        .select()
        .from(runs)
        .where(eq(runs.subject, `${subjectOf(submissionId)}:2`)),
    ).toHaveLength(1);
  });

  it('issue #109 is for admins only', async () => {
    expect((await post(`/submissions/${submissionId}/retry`, trader)).status).toBe(403);
    expect((await api('POST', `/submissions/${submissionId}/retry`)).status).toBe(401);
    expect((await row()).status).toBe('stalled');
  });

  it('issue #109 refuses what isn’t stalled, or no longer counts, or can’t run, and changes nothing', async () => {
    const code = async () => {
      const res = await post(`/submissions/${submissionId}/retry`, admin);
      return [res.status, res.body.error?.code];
    };
    expect((await post('/submissions/00000000-0000-0000-0000-000000000000/retry', admin)).status).toBe(404);
    expect((await post('/submissions/nope/retry', admin)).status).toBe(404);

    await db.update(images).set({ status: 'failed', error: 'image_not_found' });
    expect(await code()).toEqual([422, 'verifier_unusable']);
    await db.update(images).set({ status: 'done', error: null });

    await db.update(submissions).set({ bundleSha256: null }).where(eq(submissions.id, submissionId));
    expect(await code()).toEqual([409, 'not_copied']);
    await db
      .update(submissions)
      .set({ bundleSha256: '9'.repeat(64) })
      .where(eq(submissions.id, submissionId));

    await db.update(markets).set({ status: 'resolved' }).where(eq(markets.id, marketId));
    expect(await code()).toEqual([409, 'market_not_open']);
    await db.update(markets).set({ status: 'open' }).where(eq(markets.id, marketId));

    expect((await row()).status).toBe('stalled');
    expect(await db.select().from(runs)).toHaveLength(1);
    expect((await post(`/submissions/${submissionId}/retry`, admin)).status).toBe(200);
    expect(await code()).toEqual([409, 'not_stalled']);
  });
});

describe('giving up on a stalled submission (issue #109)', () => {
  it('issue #109 ends it couldnt_finish, reason abandoned, and the market it held resolves NO', async () => {
    await pastDue();
    const res = await post(`/submissions/${submissionId}/give-up`, admin);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: submissionId, status: 'couldnt_finish', reason: 'abandoned' });
    expect((await row()).decidedAt).toBeInstanceOf(Date);
    expect(await market()).toMatchObject({ status: 'resolved', resolvedSubmissionId: null });
    expect(await wonBy()).toBe('no');
    const again = await post(`/submissions/${submissionId}/give-up`, admin);
    expect([again.status, again.body.error.code]).toEqual([409, 'not_stalled']);
  });

  it('issue #109 leaves a market before its due date open', async () => {
    expect((await post(`/submissions/${submissionId}/give-up`, admin)).status).toBe(200);
    expect((await market()).status).toBe('open');
  });

  it('issue #109 is for admins only', async () => {
    expect((await post(`/submissions/${submissionId}/give-up`, trader)).status).toBe(403);
    expect((await row()).status).toBe('stalled');
  });
});

describe('the answer to an operator action on a submission that is not public (issue #144)', () => {
  // #151 review, item 1: both read the submission back as the admin, who may see it.
  it.each(['retry', 'give-up'])('issue #144 %s answers the admin 200 with the submission', async (action) => {
    const res = await post(`/submissions/${submissionId}/${action}`, admin);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: submissionId, submitter: 'prover' });
    expect(res.body.status).not.toBe('passed');
    // Still not public.
    expect((await api('GET', `/submissions/${submissionId}`)).status).toBe(404);
    expect((await api('GET', `/submissions/${submissionId}`, { token: trader })).status).toBe(404);
  });
});

describe('copying a failed image again (issue #109)', () => {
  it('issue #109 queues the failed copies of a verifier, without registering it again', async () => {
    await db.update(images).set({ status: 'failed', error: 'image_not_found', failures: 3 });
    expect((await api('GET', '/verifiers/lean')).body.state).toBe('failed');
    expect((await post('/verifiers/lean/images/retry', trader)).status).toBe(403);
    const res = await post('/verifiers/lean/images/retry', admin);
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('preparing');
    expect(await db.select().from(images)).toEqual([
      expect.objectContaining({ status: 'queued', failures: 0, error: null }),
    ]);
    expect(await db.select().from(verifiers)).toHaveLength(1);
    expect((await post('/verifiers/nope/images/retry', admin)).status).toBe(404);
  });
});

describe('a market a stalled submission holds (issue #109)', () => {
  it('issue #109 is reported when its due date passes and once a day after, not every minute', async () => {
    const dueAt = await justAfter();
    await db.update(markets).set({ dueAt }).where(eq(markets.id, marketId));
    const alarms = new MemoryAlarms();
    const at = (minutes: number) => new Date(dueAt.getTime() + minutes * 60_000 + 5_000);
    const told = [];
    for (const minute of [0, 1, 60, 1439, 1440, 1441, 2880]) told.push(...(await warnOfHeld(db, alarms, at(minute))));
    expect(told).toEqual([marketId, marketId, marketId]);
    expect(alarms.raised[0]).toMatchObject({ kind: 'market_held', marketId, submissionId });
    expect(alarms.raised[0].message).toContain(submissionId);
  });

  it('review of PR #119 2: a resubmission past the due date that stalls is reported and can be retried', async () => {
    // Only the resubmission holds the market: the stalled one from `beforeEach` was given up on.
    await db
      .update(submissions)
      .set({ status: 'couldnt_finish', reason: 'abandoned', decidedAt: new Date() })
      .where(eq(submissions.id, submissionId));
    const code: SubmissionLocator = { ...locator, git: { ...locator.git, commit: '8'.repeat(40) } };
    const first = (await createSubmission({ marketId, accountId: proverId, locator: code })).submission;
    await decide(db, first.id, { verdict: 'couldnt_finish', reason: 'timeout' });
    const dueAt = new Date(first.createdAt.getTime() + 1);
    await db.update(markets).set({ dueAt }).where(eq(markets.id, marketId));
    // Within the 2 days its author submits the same code again, past the due date: it counts as made in time.
    const again = (await createSubmission({ marketId, accountId: proverId, locator: code })).submission;
    expect(again.createdAt.getTime()).toBeGreaterThan(dueAt.getTime());
    expect(again.countsAt).toEqual(first.createdAt);
    // Copied as the minute would, so that it has a run to stall (issue #144).
    await copySubmission(again.id);
    await stall(again.id);
    const alarms = new MemoryAlarms();
    expect(await warnOfHeld(db, alarms, new Date(dueAt.getTime() + 5_000))).toEqual([marketId]);
    expect(alarms.raised[0]).toMatchObject({ kind: 'market_held', marketId, submissionId: again.id });
    const res = await post(`/submissions/${again.id}/retry`, admin);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: again.id, status: 'queued' });
  });

  it('issue #109 is not reported before its due date, or once nothing stalled holds it', async () => {
    const alarms = new MemoryAlarms();
    expect(await warnOfHeld(db, alarms)).toEqual([]);
    await pastDue();
    await db.update(submissions).set({ status: 'queued' }).where(eq(submissions.id, submissionId));
    expect(await warnOfHeld(db, alarms)).toEqual([]);
    expect(alarms.raised).toEqual([]);
  });
});

describe('the operator actions in the OpenAPI document (issue #109)', () => {
  it.each(['/submissions/{id}/retry', '/submissions/{id}/give-up', '/verifiers/{id}/images/retry'])(
    'issue #109 lists POST %s for admins only',
    (path) => {
      const operation = openApiDocument().paths?.[path]?.post;
      expect(operation?.security).toEqual([{ bearer: ['admin'] }, { session: [] }]);
      expect(Object.keys(operation?.responses ?? {})).toEqual(expect.arrayContaining(['200', '403', '404']));
    },
  );
});
