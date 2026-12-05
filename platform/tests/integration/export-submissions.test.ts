/** Issue #33: a proof submitted as an export its submitter built and uploaded, instead of a repository. */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPool } from '@/db';
import { challenges, exportUploads, markets, submissions, verifiers, type Challenge, type Verifier } from '@/db/schema';
import { nodes, runs } from '@/db/verify-schema';
import { Manifest, type StepReport } from '@/lib/contract';
import { EXPORT_BYTES_PER_DAY, EXPORT_UPLOADS_PER_DAY, exportKey, MAX_EXPORT_BYTES } from '@/lib/exports';
import { requireChecked } from '@/server/compute/challenge';
import { lease, report } from '@/server/compute/queue';
import { createMarket } from '@/server/engine';
import { pause, resume } from '@/server/market-admin';
import { resubmitWindows, settleDue } from '@/server/verification/outcome';
import { setExportStore, type ExportStore } from '@/server/exports';
import { retrySubmission } from '@/server/operators';
import { createExportSubmission } from '@/server/submissions';
import { api, personWithToken } from './api-client';
import { closePool, db, imagesCopied, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

const sha = (c: string) => c.repeat(64);
const small = { cpus: 1, memoryMb: 128, diskMb: 16 };
const step = (name: string, inputs: string[], more: object = {}) => ({
  name,
  group: name,
  image: `x/y@sha256:${sha('a')}`,
  command: ['x'],
  inputs,
  limits: { pids: 8 },
  ...more,
});
const raw = (withExports = true) => ({
  version: 1,
  name: 'x',
  groups: Object.fromEntries(['build', 'judge', 'unpack', 'kernel'].map((g) => [g, { min: small, default: small }])),
  entrypoints: {
    check_challenge: {
      inputs: ['challenge'],
      steps: [step('build', ['job.challenge'], { outputs: [{ name: 'o', maxBytes: 10 }] })],
      evidence: ['build.o'],
      results: { challenge_export: 'build.o' },
    },
    verify: {
      inputs: ['challenge', 'submission', 'challenge_export'],
      steps: [step('judge', ['job.challenge_export', 'job.submission'], { check: true })],
    },
    ...(withExports
      ? {
          verify_export: {
            inputs: ['export', 'challenge_export'],
            steps: [
              step('unpack', ['job.export'], { check: true, outputs: [{ name: 'export', maxBytes: 100 }] }),
              step('kernel', ['unpack.export', 'job.challenge_export'], { check: true }),
            ],
          },
        }
      : {}),
  },
});

/** The store as the verification Worker answers for it: what was uploaded, and when. */
class FakeStore implements ExportStore {
  files = new Map<string, { bytes: number; uploadedAt: string }>();
  async placeExport(accountId: string, sha256: string, bytes: number) {
    return {
      url: `https://store.example/${exportKey(accountId, sha256)}?signed`,
      method: 'PUT' as const,
      headers: { 'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64') },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      bytes,
    };
  }
  async exportStored(accountId: string, sha256: string) {
    return this.files.get(exportKey(accountId, sha256)) ?? null;
  }
  upload(accountId: string, sha256: string, bytes: number, at = new Date()) {
    this.files.set(exportKey(accountId, sha256), { bytes, uploadedAt: at.toISOString() });
  }
}

let store: FakeStore;
let challenge: Challenge;
let verifier: Verifier;
let marketId: string;
let checkRun: string;
let creatorId: string;

async function setUp(withExports = true) {
  const manifest = Manifest.parse(raw(withExports));
  await makeChallenge('collatz');
  [challenge] = await db
    .update(challenges)
    .set({ bundleSha256: sha('c') })
    .returning();
  const made = await makeVerifier();
  [verifier] = await db.update(verifiers).set({ manifest }).where(eq(verifiers.id, made.id)).returning();
  await imagesCopied(manifest);
  const creator = (await makeTrader('creator')).id;
  creatorId = creator;
  const now = new Date();
  await db.insert(nodes).values({ id: 'n', tokenSha256: 'n', expiresAt: new Date(now.getTime() + 1e9), ...small });
  await expect(requireChecked(challenge, verifier, creator, db, now)).rejects.toMatchObject({ status: 503 });
  const { job } = (await lease(db, 'n', { now }))!;
  const built: StepReport = {
    step: 'build',
    end: { kind: 'exited', code: 0 },
    outputs: [{ name: 'o', sha256: sha('7'), bytes: 3 }],
  };
  expect(await report(db, job.id, job.leaseNo, [built], { now })).toBe('done');
  checkRun = (await db.select().from(runs))[0].id;
  const market = await createMarket({
    challengeId: challenge.id,
    verifierId: verifier.id,
    creatorId: creator,
    dueAt: new Date(Date.now() + 86_400_000),
  });
  marketId = market.marketId;
}

beforeEach(async () => {
  await resetDatabase();
  store = new FakeStore();
  setExportStore(store);
}, 60_000);
afterEach(() => setExportStore(null));
afterAll(closePool);

const ask = (token: string, sha256: string, bytes: number) =>
  api('POST', '/exports', { token, body: { sha256, bytes } });
const submit = (token: string, sha256: string, source?: string) =>
  api('POST', `/markets/${marketId}/submissions`, {
    token,
    body: { locator: { export: { sha256 }, ...(source ? { source } : {}) } },
  });

describe('uploading an export (issue #33)', () => {
  it('I33-AC3: answers where to put the file, signed for its sha256, up to the size we take', async () => {
    const { token } = await personWithToken('prover');
    const res = await ask(token, sha('1'), 1234);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sha256: sha('1'), bytes: 1234, upload: { method: 'PUT' } });
    expect(res.body.upload.url).toContain(sha('1'));
    expect(res.body.upload.headers['x-amz-checksum-sha256']).toBe(Buffer.from(sha('1'), 'hex').toString('base64'));
    expect((await ask(token, sha('1'), MAX_EXPORT_BYTES + 1)).status).toBe(400);
    expect((await ask(token, 'nothex', 10)).status).toBe(400);
    expect((await api('POST', '/exports', { body: { sha256: sha('1'), bytes: 10 } })).status).toBe(401);
  });

  it('I33-AC3: is unavailable where nothing can sign for the store', async () => {
    setExportStore(null);
    const { token } = await personWithToken('prover');
    expect(await ask(token, sha('1'), 10)).toMatchObject({ status: 503 });
  });

  it('I33-AC4: counts an account’s uploads and bytes of a day, the same file once', async () => {
    const { token, account } = await personWithToken('prover');
    for (let i = 0; i < EXPORT_UPLOADS_PER_DAY; i++) {
      expect((await ask(token, i.toString(16).padStart(64, '0'), 10)).status).toBe(200);
    }
    expect((await ask(token, '0'.repeat(64), 10)).status).toBe(200);
    const over = await ask(token, sha('f'), 10);
    expect(over).toMatchObject({ status: 429, body: { error: { code: 'too_many_uploads' } } });
    // A day later, again.
    await db
      .update(exportUploads)
      .set({ createdAt: new Date(Date.now() - 86_400_001) })
      .where(eq(exportUploads.accountId, account.id));
    expect((await ask(token, sha('f'), 10)).status).toBe(200);

    const other = await personWithToken('other');
    const big = MAX_EXPORT_BYTES;
    for (let i = 0; i < Math.floor(EXPORT_BYTES_PER_DAY / big); i++) {
      expect((await ask(other.token, i.toString(16).padStart(64, 'a'), big)).status).toBe(200);
    }
    expect((await ask(other.token, sha('e'), 1)).status).toBe(429);
  });
});

describe('submitting an export (issue #33)', () => {
  beforeEach(() => setUp());

  it('I33-AC5: starts the verifier’s verify_export on the file and the challenge’s export, without a copy', async () => {
    const { token, account } = await personWithToken('prover');
    await ask(token, sha('1'), 500);
    store.upload(account.id, sha('1'), 500);
    const res = await submit(token, sha('1'), 'https://github.com/me/proof');
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'queued',
      snapshot: null,
      sourceUrl: null,
      locator: { export: { sha256: sha('1'), bytes: 500 }, source: 'https://github.com/me/proof' },
    });
    const run = (await db.select().from(runs)).find((r) => r.subject === `submission:${res.body.id}`)!;
    expect(run.entrypoint).toBe('verify_export');
    expect(run.payload.inputs).toEqual({
      export: { key: exportKey(account.id, sha('1')), sha256: sha('1') },
      challenge_export: { key: `evidence/runs/${checkRun}/build.o.${sha('7')}`, sha256: sha('7') },
    });
    expect(run.payload.params).toMatchObject({ export: { sha256: sha('1'), bytes: 500 } });
    // Its first group can be leased at once.
    const leased = await lease(db, 'n', { now: new Date() });
    expect(leased?.job.group).toBe('unpack');
  });

  it('selects a named upload entry point and scopes reuse to the method and its values', async () => {
    const { token, account } = await personWithToken('prover');
    const original = verifier.manifest;
    const pipeline = original.entrypoints.verify_export;
    const manifest = Manifest.parse({
      ...original,
      entrypoints: {
        check_challenge: original.entrypoints.check_challenge,
        check_first: pipeline,
        check_second: pipeline,
      },
      submissionMethods: {
        first: { source: 'upload', entrypoint: 'check_first', fields: { level: { type: 'integer', label: 'Level' } } },
        second: { source: 'upload', entrypoint: 'check_second' },
      },
      presentation: { submissionMethods: { first: { label: 'First' }, second: { label: 'Second' } } },
    });
    await db.update(verifiers).set({ manifest }).where(eq(verifiers.id, verifier.id));
    const hash = sha('1');
    const upload = (method?: string, params?: object) =>
      api('POST', '/exports', { token, body: { marketId, sha256: hash, bytes: 10, method, params } });
    const make = (method?: string, params?: object) =>
      api('POST', `/markets/${marketId}/submissions`, {
        token,
        body: { method, locator: { export: { sha256: hash }, params } },
      });

    expect(await upload()).toMatchObject({ status: 422 });
    expect(await upload('first')).toMatchObject({ status: 422 });
    expect(await upload('first', { level: 1 })).toMatchObject({ status: 200 });
    store.upload(account.id, hash, 10);
    expect(await make()).toMatchObject({ status: 422 });
    expect(await make('check_challenge')).toMatchObject({ status: 422 });
    const first = await make('first', { level: 1 });
    expect(first).toMatchObject({ status: 201, body: { method: 'first', locator: { params: { level: 1 } } } });
    expect(await make('first', { level: 1 })).toMatchObject({ status: 200, body: { id: first.body.id } });
    const differentParams = await make('first', { level: 2 });
    expect(differentParams.status).toBe(201);
    const second = await make('second');
    expect(second).toMatchObject({ status: 201, body: { method: 'second' } });
    const started = await db.select().from(runs);
    expect(started.find((r) => r.subject === `submission:${first.body.id}`)).toMatchObject({
      entrypoint: 'check_first',
      payload: { params: { export: { params: { level: 1 } } } },
    });
    expect(started.find((r) => r.subject === `submission:${second.body.id}`)).toMatchObject({
      entrypoint: 'check_second',
    });
  });

  it('I33-AC6: refuses a file the account didn’t ask to upload, that isn’t there, or that is too old', async () => {
    const { token, account } = await personWithToken('prover');
    store.upload(account.id, sha('2'), 10);
    expect(await submit(token, sha('2'))).toMatchObject({
      status: 422,
      body: { error: { code: 'export_not_uploaded' } },
    });
    await ask(token, sha('3'), 10);
    expect(await submit(token, sha('3'))).toMatchObject({
      status: 422,
      body: { error: { code: 'export_not_uploaded' } },
    });
    await ask(token, sha('4'), 10);
    store.upload(account.id, sha('4'), 10, new Date(Date.now() - 4 * 86_400_000));
    expect(await submit(token, sha('4'))).toMatchObject({
      status: 422,
      body: { error: { code: 'export_not_uploaded' } },
    });
    expect(await submit(token, 'x')).toMatchObject({ status: 400 });
    const bad = await api('POST', `/markets/${marketId}/submissions`, {
      token,
      body: { locator: { export: { sha256: sha('4') }, source: 'javascript:alert(1)' } },
    });
    expect(bad.status).toBe(400);
    expect(await db.select().from(submissions)).toEqual([]);
  });

  it('I33-AC7: the same file again is the same submission, and a verdict on it is everybody’s', async () => {
    const { token, account } = await personWithToken('prover');
    await ask(token, sha('5'), 10);
    store.upload(account.id, sha('5'), 10);
    const first = await submit(token, sha('5'));
    const again = await submit(token, sha('5'));
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body.id).toBe(first.body.id);
    await db.update(submissions).set({ status: 'passed' }).where(eq(submissions.id, first.body.id));
    const someone = await personWithToken('someone');
    const theirs = await submit(someone.token, sha('5'));
    expect(theirs).toMatchObject({ status: 200, body: { id: first.body.id, status: 'passed' } });
    expect(await db.select().from(runs)).toHaveLength(2);
  });

  it('I33-AC9: shows the export by its hash, and its source as the submitter’s word', async () => {
    // Its own submitter sees it while it waits; others only once it passes (issue #144).
    const { token, account } = await personWithToken('prover');
    await ask(token, sha('6'), 77);
    store.upload(account.id, sha('6'), 77);
    const made = await submit(token, sha('6'));
    const shown = await api('GET', `/submissions/${made.body.id}`, { token });
    expect(shown.body.locator).toEqual({ export: { sha256: sha('6'), bytes: 77 }, source: null });
    expect(shown.body.sourceUrl).toBeNull();
    const listed = await api('GET', `/markets/${marketId}/submissions`, { token });
    expect(listed.body.items[0].locator.export.sha256).toBe(sha('6'));
  });
});

describe('whose upload counts (issue #33)', () => {
  beforeEach(() => setUp());

  it('I33-AC6: a file counts only for the account that sent its bytes, not one that only knows its hash', async () => {
    const prover = await personWithToken('prover');
    await ask(prover.token, sha('8'), 10);
    store.upload(prover.account.id, sha('8'), 10);
    const theirs = await submit(prover.token, sha('8'));
    expect(theirs.status).toBe(201);
    // The hash is on the prover's public page; the bytes are not.
    const copier = await personWithToken('copier');
    expect((await ask(copier.token, sha('8'), 10)).status).toBe(200);
    expect(await submit(copier.token, sha('8'))).toMatchObject({
      status: 422,
      body: { error: { code: 'export_not_uploaded' } },
    });
    expect(await db.select().from(submissions)).toHaveLength(1);
  });

  it('I33-AC6: refuses a stored file of another size than the one asked for, as not uploaded', async () => {
    const { token, account } = await personWithToken('prover');
    await ask(token, sha('9'), 10);
    store.upload(account.id, sha('9'), 0);
    expect(await submit(token, sha('9'))).toMatchObject({
      status: 422,
      body: { error: { code: 'export_not_uploaded' } },
    });
  });

  it('I33-AC6: an operator can’t retry a stalled export whose file is gone', async () => {
    const { token, account } = await personWithToken('prover');
    await ask(token, sha('a'), 10);
    store.upload(account.id, sha('a'), 10);
    const made = await submit(token, sha('a'));
    await db.update(submissions).set({ status: 'stalled' }).where(eq(submissions.id, made.body.id));
    store.files.clear();
    await expect(retrySubmission(made.body.id, db)).rejects.toMatchObject({
      status: 409,
      code: 'export_not_uploaded',
    });
  });
});

describe('exports and the markets they wait for (issue #33)', () => {
  beforeEach(() => setUp());

  it('I33-AC6: refuses the upload for a market past its due date, before counting it', async () => {
    const { token } = await personWithToken('prover');
    await db
      .update(markets)
      .set({ dueAt: new Date(Date.now() - 1000) })
      .where(eq(markets.id, marketId));
    const res = await api('POST', '/exports', { token, body: { sha256: sha('1'), bytes: 10, marketId } });
    expect(res).toMatchObject({ status: 409, body: { error: { code: 'market_closed' } } });
    expect(await db.select().from(exportUploads)).toEqual([]);
  });

  it('I33-AC4: counts nothing when the store can’t sign', async () => {
    const { token } = await personWithToken('prover');
    store.placeExport = async () => {
      throw new Error('the verification Worker is away');
    };
    expect((await ask(token, sha('1'), 10)).status).toBe(500);
    expect(await db.select().from(exportUploads)).toEqual([]);
  });

  it('I33-AC6: a held export whose file is gone by the resume ends without a run', async () => {
    const { token, account } = await personWithToken('prover');
    await pause(marketId, creatorId, 'a look', db);
    await ask(token, sha('b'), 10);
    store.upload(account.id, sha('b'), 10);
    const made = await submit(token, sha('b'));
    expect(made.status).toBe(201);
    expect(
      await db
        .select()
        .from(runs)
        .where(eq(runs.subject, `submission:${made.body.id}`)),
    ).toEqual([]);
    store.files.clear();
    await resume(marketId, creatorId, 'fine', db);
    const [row] = await db.select().from(submissions).where(eq(submissions.id, made.body.id));
    expect(row).toMatchObject({ status: 'couldnt_finish', reason: 'export_not_uploaded', heldAt: null });
    expect(
      await db
        .select()
        .from(runs)
        .where(eq(runs.subject, `submission:${made.body.id}`)),
    ).toEqual([]);
  });

  it('I85: the same export judged since ends a market’s wait for it', async () => {
    const { token, account } = await personWithToken('prover');
    await ask(token, sha('c'), 10);
    store.upload(account.id, sha('c'), 10);
    const first = await submit(token, sha('c'));
    const now = new Date();
    await db
      .update(submissions)
      .set({ status: 'couldnt_finish', reason: 'timeout', decidedAt: now })
      .where(eq(submissions.id, first.body.id));
    await db
      .update(markets)
      .set({ dueAt: new Date(now.getTime() - 1000) })
      .where(eq(markets.id, marketId));
    await db
      .update(submissions)
      .set({ createdAt: new Date(now.getTime() - 2000) })
      .where(eq(submissions.id, first.body.id));
    expect((await resubmitWindows([marketId], db, now)).has(marketId)).toBe(true);
    const [again] = await db
      .insert(submissions)
      .values({
        challengeId: challenge.id,
        verifierId: verifier.id,
        accountId: account.id,
        repoUrl: null,
        commit: null,
        sha256: sha('c'),
        exportBytes: 10,
        params: {},
        status: 'rejected',
        decidedAt: now,
      })
      .returning();
    expect(again.status).toBe('rejected');
    expect((await resubmitWindows([marketId], db, now)).has(marketId)).toBe(false);
  });

  it('F-205-AC2: an export that reaches the market while it settles is refused once it is settled, not dropped', async () => {
    const { token, account } = await personWithToken('prover');
    await ask(token, sha('d'), 10);
    store.upload(account.id, sha('d'), 10);
    const dueAt = new Date(Date.now() + 60_000);
    await db.update(markets).set({ dueAt }).where(eq(markets.id, marketId));
    const waiters = async (n: number) => {
      for (let i = 0; i < 250; i += 1) {
        const { rows } = await getPool().query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        );
        if (rows[0].n >= n) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`fewer than ${n} waiting for a lock`);
    };
    // Settlement stops after it decided NO under the market's lock: it waits for the creator's account.
    const client = await getPool().connect();
    await client.query('begin');
    await client.query('select 1 from accounts where id = $1 for update', [creatorId]);
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await client.query('commit').finally(() => client.release());
    };
    let submitting: Promise<unknown> | undefined;
    try {
      const settling = settleDue(null, db, new Date(dueAt.getTime() + 1_000));
      await waiters(1);
      const locator = { export: { sha256: sha('d') } };
      submitting = createExportSubmission({ marketId, accountId: account.id, locator }, db).catch(
        (err: unknown) => err,
      );
      await waiters(2);
      await release();
      expect(await settling).toEqual([marketId]);
      expect(await submitting).toMatchObject({ code: 'market_not_open' });
    } finally {
      await release();
      await submitting;
    }
    expect(await db.select().from(submissions)).toEqual([]);
    expect(await db.select().from(runs).where(eq(runs.entrypoint, 'verify_export'))).toEqual([]);
  });
});

describe('a verifier without verify_export (issue #33)', () => {
  beforeEach(() => setUp(false));

  it('I33-AC8: takes no exports, and nothing is run', async () => {
    const { token, account } = await personWithToken('prover');
    await ask(token, sha('1'), 10);
    store.upload(account.id, sha('1'), 10);
    expect(await submit(token, sha('1'))).toMatchObject({
      status: 422,
      body: { error: { code: 'exports_not_supported' } },
    });
    expect(await db.select().from(submissions)).toEqual([]);
  });

  it('I33-AC8: refuses the upload itself when asked for this market, before counting it', async () => {
    const { token } = await personWithToken('prover');
    const res = await api('POST', '/exports', { token, body: { sha256: sha('1'), bytes: 10, marketId } });
    expect(res).toMatchObject({ status: 422, body: { error: { code: 'exports_not_supported' } } });
    expect(await db.select().from(exportUploads)).toEqual([]);
  });
});
