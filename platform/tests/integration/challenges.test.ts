/** Challenges: a verifier's own fields, with or without a repository. */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges, verifiers } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import { Manifest } from '@/lib/contract';
import { createMarket } from '@/server/engine';
import { createChallenge } from '@/server/challenges';
import { copySubmission, createSubmission } from '@/server/submissions';
import { api, personWithToken } from './api-client';
import { closePool, db, makeTrader, makeVerifier, imagesCopied, resetDatabase } from './helpers';

const small = { cpus: 1, memoryMb: 128, diskMb: 16 };
const raw = (source: string, inputs: string[]) => ({
  version: 1,
  name: 'x',
  parameters: {
    challenge: {
      source,
      fields: {
        score: { type: 'integer', label: 'Score', min: 0 },
        mode: { type: 'choice', label: 'Mode', options: ['a', 'b'], optional: true },
      },
    },
    submission: { fields: { entry: { type: 'string', label: 'Entry' } } },
  },
  groups: { g: { min: small, default: small } },
  entrypoints: {
    verify: {
      inputs,
      steps: [
        {
          name: 'judge',
          group: 'g',
          image: `x/y@sha256:${'a'.repeat(64)}`,
          command: ['x'],
          limits: { pids: 8 },
          check: true,
        },
      ],
    },
  },
});

let account: string;
beforeEach(async () => {
  await resetDatabase();
  account = (await makeTrader('creator')).id;
});
afterAll(closePool);

const verifier = async (slug: string, source: 'required' | 'none') => {
  const made = await makeVerifier(slug);
  const manifest = Manifest.parse(raw(source, source === 'none' ? ['submission'] : ['challenge', 'submission']));
  await db.update(verifiers).set({ manifest }).where(eq(verifiers.id, made.id));
  await imagesCopied(manifest);
  return made.id;
};
const git = { repoUrl: 'https://github.com/x/y', commit: '1'.repeat(40) };
const create = (verifierId: string, params: Record<string, string | number>, repo: typeof git | null = git) =>
  createChallenge({ title: 'T', verifierId, locator: { git: repo, params }, createdBy: account }, db);

describe('a challenge', () => {
  it('is one for each verifier, repository and values', async () => {
    const [one, two] = [await verifier('one', 'required'), await verifier('two', 'required')];
    const first = await create(one, { score: 1 });
    expect(first.created).toBe(true);
    expect((await create(one, { score: 1 })).challenge.id).toBe(first.challenge.id);
    for (const other of [
      await create(one, { score: 2 }),
      await create(one, { score: 1, mode: 'a' }),
      await create(one, { score: 1 }, { ...git, commit: '2'.repeat(40) }),
      await create(two, { score: 1 }),
    ]) {
      expect(other.created).toBe(true);
    }
    expect((await create(one, { mode: 'a', score: 1 })).created).toBe(false);
    expect(await db.select().from(challenges)).toHaveLength(5);
  });

  // Issue #27: the loser of a race got 409 slug_taken instead of the challenge.
  it('I27: created twice at once is one challenge, returned to both', async () => {
    const one = await verifier('one', 'required');
    for (let round = 0; round < 3; round += 1) {
      const both = await Promise.all([create(one, { score: round }), create(one, { score: round })]);
      expect(both[0].challenge.id).toBe(both[1].challenge.id);
      expect(both.map((b) => b.created).sort()).toEqual([false, true]);
    }
    expect(await db.select().from(challenges)).toHaveLength(3);
  });

  it('has the values its verifier wants, and a repository only if it wants one', async () => {
    const [required, none] = [await verifier('required', 'required'), await verifier('none', 'none')];
    for (const [id, params, repo] of [
      [required, { score: 1 }, null],
      [none, { score: 1 }, git],
      [none, { score: -1 }, null],
      [none, {}, null],
      [none, { score: 1, module: 'M' }, null],
    ] as const) {
      await expect(create(id, params, repo)).rejects.toMatchObject({ status: 400, code: 'validation_error' });
    }
    const { challenge } = await create(none, { score: 1 }, null);
    expect(challenge).toMatchObject({ repoUrl: null, commit: null, sha256: null, params: { score: 1 } });
    expect((await create(none, { score: 1 }, null)).challenge.id).toBe(challenge.id);
  });

  it('without a repository takes submissions, which are judged with its values', async () => {
    const id = await verifier('none', 'none');
    const { challenge } = await create(id, { score: 7 }, null);
    const dueAt = new Date(Date.now() + 86_400_000);
    const market = await createMarket({ challengeId: challenge.id, creatorId: account, dueAt }, db);
    const prover = (await makeTrader('prover')).id;
    const submit = async (params: Record<string, string>) => {
      const made = await createSubmission({ marketId: market.marketId, accountId: prover, locator: { git, params } });
      await copySubmission(made.submission.id);
      return made;
    };
    await expect(submit({ module: 'M' })).rejects.toMatchObject({ code: 'invalid_job' });
    await submit({ entry: 'main' });
    expect((await submit({ entry: 'main' })).created).toBe(false);
    expect((await submit({ entry: 'other' })).created).toBe(true);
    const [run] = await db.select().from(runs);
    expect(run.payload.params).toMatchObject({
      challenge: { params: { score: 7 } },
      submission: { params: { entry: 'main' } },
    });
    expect(Object.keys(run.payload.inputs)).toEqual(['submission']);
  });

  it('can’t be used with another verifier', async () => {
    const [one, two] = [await verifier('one', 'none'), await verifier('two', 'none')];
    const { challenge } = await create(one, { score: 1 }, null);
    const { token } = await personWithToken('alice');
    const body = { challenge: challenge.id, verifier: two, dueAt: new Date(Date.now() + 86_400_000).toISOString() };
    expect((await api('POST', '/markets', { token, body })).body.error.code).toMatch(
      /validation_error|verifier_not_ready/,
    );
    await expect(
      createMarket(
        { challengeId: challenge.id, verifierId: two, creatorId: account, dueAt: new Date(Date.now() + 1e8) },
        db,
      ),
    ).rejects.toMatchObject({ code: 'invalid_market' });
  });

  it('is found by its values', async () => {
    const id = await verifier('one', 'none');
    const { challenge } = await create(id, { score: 1, mode: 'b' }, null);
    await createMarket({ challengeId: challenge.id, creatorId: account, dueAt: new Date(Date.now() + 1e8) }, db);
    const found = await api('GET', '/markets?q=mode');
    expect(found.body.items).toHaveLength(1);
    expect(found.body.items[0].challenge.locator).toEqual({ git: null, params: { score: 1, mode: 'b' } });
  });
});

describe('a manifest', () => {
  it('can’t ask for a repository its challenges don’t have', () => {
    expect(Manifest.safeParse(raw('none', ['challenge', 'submission'])).success).toBe(false);
    expect(Manifest.safeParse(raw('none', ['submission'])).success).toBe(true);
  });
});
