/** A verifier that looks at a challenge before there is a market on it. */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges, verifiers, type Challenge, type Verifier } from '@/db/schema';
import { nodes, runs, wallets } from '@/db/verify-schema';
import { Manifest, type StepReport } from '@/lib/contract';
import { checkedInputs, requireChecked } from '@/server/compute/challenge';
import { failed, lease, MAX_RETRIES, report } from '@/server/compute/queue';
import { createMarket } from '@/server/engine';
import { copySubmission, createSubmission } from '@/server/submissions';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, imagesCopied, resetDatabase } from './helpers';

const sha = (c: string) => c.repeat(64);
const small = { cpus: 1, memoryMb: 128, diskMb: 16 };
const step = (name: string, inputs: string[], more: object) => ({
  name,
  group: name,
  image: `x/y@sha256:${sha('a')}`,
  command: ['x'],
  inputs,
  limits: { pids: 8 },
  ...more,
});
const raw = (over: object = {}, verifyInputs = ['challenge', 'submission', 'export']) => ({
  version: 1,
  name: 'x',
  groups: { build: { min: small, default: small }, judge: { min: small, default: small } },
  entrypoints: {
    check_challenge: {
      inputs: ['challenge'],
      steps: [step('build', ['job.challenge'], { outputs: [{ name: 'o', maxBytes: 10 }] })],
      evidence: ['build.o'],
      results: { export: 'build.o' },
      ...over,
    },
    verify: { inputs: verifyInputs, steps: [step('judge', ['job.export', 'job.submission'], { check: true })] },
  },
});
const manifest = Manifest.parse(raw());

let challenge: Challenge;
let verifier: Verifier;
let account: string;
let now: Date;

beforeEach(async () => {
  await resetDatabase();
  now = new Date();
  await makeChallenge('collatz');
  [challenge] = await db
    .update(challenges)
    .set({ bundleSha256: sha('c') })
    .returning();
  const made = await makeVerifier();
  [verifier] = await db.update(verifiers).set({ manifest }).where(eq(verifiers.id, made.id)).returning();
  await imagesCopied(manifest);
  account = (await makeTrader('creator')).id;
  await db.insert(nodes).values({ id: 'n', tokenSha256: 'n', expiresAt: new Date(now.getTime() + 1e9), ...small });
});
afterAll(closePool);

const ask = () => requireChecked(challenge, verifier, account, db, now);
const later = () => (now = new Date(now.getTime() + 120_000));
const run = async (over: Partial<StepReport> = {}) => {
  const { job } = (await lease(db, 'n', { now }))!;
  const made: StepReport = {
    step: 'build',
    end: { kind: 'exited', code: 0 },
    outputs: [{ name: 'o', sha256: sha('7'), bytes: 3 }],
    ...over,
  };
  expect(await report(db, job.id, job.leaseNo, [made], { now })).toBe('done');
};
const checking = { status: 503, code: 'challenge_being_checked' };

describe('a manifest with a check of challenges', () => {
  it.each<[string, object, string[]?]>([
    ['an input nothing gives', { inputs: ['challenge', 'submission'] }],
    ['a result that isn’t evidence', { evidence: [] }],
    ['a result called like an input', { results: { submission: 'build.o' } }],
    ['a result that doesn’t exist', { results: { export: 'build.x' } }],
    ['a verify that wants what it doesn’t make', {}, ['submission', 'other']],
  ])('is refused with %s', (_, over, inputs) => {
    expect(Manifest.safeParse(raw(over, inputs)).success).toBe(false);
  });
});

describe('a challenge', () => {
  it('is checked once, whoever asks, and the check is paid by the first', async () => {
    await expect(Promise.all([ask(), ask()])).rejects.toMatchObject(checking);
    await expect(ask()).rejects.toMatchObject(checking);
    expect(await db.select().from(runs)).toHaveLength(1);
    await run();
    await expect(ask()).resolves.toBeUndefined();
    expect(await db.select().from(runs)).toHaveLength(1);
    expect((await db.select().from(wallets))[0].accountId).toBe(account);
  });

  it('stores the first passing check’s declared preview and source location', async () => {
    const withPreview = Manifest.parse({
      ...raw({
        steps: [step('build', ['job.challenge'], { outputs: [{ name: 'o', maxBytes: 512, json: true }] })],
      }),
      presentation: {
        challenge: {
          statement: { label: 'Statement', source: { kind: 'checkOutput', ref: 'build.o' } },
        },
      },
    });
    [verifier] = await db
      .update(verifiers)
      .set({ manifest: withPreview })
      .where(eq(verifiers.id, verifier.id))
      .returning();
    await expect(ask()).rejects.toMatchObject(checking);
    const location = { path: 'challenge.txt', startLine: 3, endLine: 5 };
    await run({
      outputs: [
        {
          name: 'o',
          sha256: sha('7'),
          bytes: 130,
          value: {
            text: 'Every integer is the sum of two consecutive triangular numbers or their negatives.',
            location,
          },
        },
      ],
    });
    await expect(ask()).resolves.toBeUndefined();
    const [saved] = await db.select().from(challenges).where(eq(challenges.id, challenge.id));
    expect(saved.statement).toContain('consecutive triangular numbers');
    expect(saved.statementLocation).toEqual(location);
  });

  it('gives submissions what the check made of it', async () => {
    await expect(ask()).rejects.toMatchObject(checking);
    await run();
    const [made] = await db.select().from(runs);
    const dueAt = new Date(Date.now() + 86_400_000);
    const market = await createMarket({
      challengeId: challenge.id,
      verifierId: verifier.id,
      creatorId: account,
      dueAt,
    });
    const { submission } = await createSubmission({
      marketId: market.marketId,
      accountId: (await makeTrader('prover')).id,
      locator: { git: { repoUrl: 'https://github.com/x/s', commit: '1'.repeat(40) }, params: {} },
    });
    await copySubmission(submission.id);
    const all = await db.select().from(runs);
    const verify = all.find((r) => r.subject === `submission:${submission.id}`);
    expect(verify?.payload.inputs.export).toEqual({
      key: `evidence/runs/${made.id}/build.o.${sha('7')}`,
      sha256: sha('7'),
    });
  });

  it('stays what it was when it is checked again', async () => {
    await expect(ask()).rejects.toMatchObject(checking);
    await run();
    const [first] = await db.select().from(runs);
    await db.insert(runs).values({ ...first, id: randomUUID(), subject: `${first.subject}9`, createdAt: later() });
    const { export: input } = await checkedInputs(db, challenge.id, verifier.id, manifest);
    expect(input.key).toContain(first.id);
  });

  it('that can’t be judged gets no market, until it can', async () => {
    await expect(ask()).rejects.toMatchObject(checking);
    await run({ end: { kind: 'exited', code: 1 }, outputs: [] });
    // Its build failed, which is no verdict on it.
    await expect(ask()).rejects.toMatchObject({ status: 503, code: 'challenge_not_checked' });
    const invalid = {
      outcome: 'ran' as const,
      verdict: 'couldnt_finish' as const,
      reason: 'challenge_invalid',
      message: 'm',
    };
    await db.update(runs).set({ result: invalid });
    await expect(ask()).rejects.toMatchObject({ status: 422, code: 'challenge_invalid' });
    await expect(checkedInputs(db, challenge.id, verifier.id, manifest)).rejects.toMatchObject({ code: 'invalid_job' });
    later();
    await expect(ask()).rejects.toMatchObject(checking);
    await run();
    await expect(ask()).resolves.toBeUndefined();
  });

  it('is checked again after a failure on our side, or when the first had no quota left', async () => {
    await expect(ask()).rejects.toMatchObject(checking);
    for (let i = 0; i <= MAX_RETRIES; i++) {
      if (i > 0) now = new Date(now.getTime() + 3_600_000);
      const { job } = (await lease(db, 'n', { now }))!;
      await failed(db, job.id, job.leaseNo, { now });
    }
    await expect(ask()).rejects.toMatchObject({ status: 503, code: 'challenge_not_checked' });
    expect(await db.select().from(runs)).toHaveLength(1);
    later();
    await expect(ask()).rejects.toMatchObject(checking);
    await db.update(runs).set({ status: 'done', result: { outcome: 'quota_exhausted' }, endedAt: now });
    later();
    await expect(ask()).rejects.toMatchObject(checking);
    expect(await db.select().from(runs)).toHaveLength(3);
  });

  it('isn’t checked for an account that can’t pay', async () => {
    await db.insert(wallets).values({ accountId: account, freeMicro: 0n, freeAt: now });
    await expect(ask()).rejects.toMatchObject({ status: 402, code: 'quota_exhausted' });
    expect(await db.select().from(runs)).toEqual([]);
  });

  it('needs no check when the verifier has none', async () => {
    const { verify } = manifest.entrypoints;
    const without = { ...manifest, entrypoints: { verify: { ...verify, inputs: ['challenge', 'submission'] } } };
    await expect(requireChecked(challenge, { ...verifier, manifest: without }, account, db)).resolves.toBeUndefined();
    expect(await checkedInputs(db, challenge.id, verifier.id, without)).toEqual({});
  });
});
