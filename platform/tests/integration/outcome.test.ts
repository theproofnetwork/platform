/** What a verdict does to a market (F-005), against a real Postgres. Verdicts are made up (`scripts/stand-in.ts`). */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { markets, outcomes, submissions, verificationEvidence } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import type { SubmissionLocator } from '@/lib/locators';
import { createMarket } from '@/server/engine';
import { createSubmission } from '@/server/submissions';
import { settleDue } from '@/server/verification/outcome';
import { findEvidence } from '@/server/views';
import { decide, type MadeUp } from '../../scripts/stand-in';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

const passed: MadeUp = { verdict: 'passed', reason: 'ok' };
const rejected: MadeUp = { verdict: 'rejected', reason: 'sorry' };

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
const submit = (n: number) => createSubmission({ marketId, accountId, locator: locator(n) });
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
    expect(await findEvidence(id)).toBeNull();
    await decide(db, id, passed);
    expect((await row(id)).evidenceUrl).toBe(`http://test.local/api/v1/submissions/${id}/evidence`);
    expect(await findEvidence(id)).toMatchObject({ submissionId: id, verdict: 'passed' });
  });

  it('F-005-AC6 the evidence is written once and never replaced', async () => {
    const { id } = (await submit(1)).submission;
    await decide(db, id, rejected);
    const forged = { submissionId: id, verdict: 'passed', reason: 'ok', message: 'forged', runs: [] };
    await expect(db.insert(verificationEvidence).values({ ...forged, decidedAt: new Date() })).rejects.toThrow();
    expect((await findEvidence(id))!.verdict).toBe('rejected');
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
