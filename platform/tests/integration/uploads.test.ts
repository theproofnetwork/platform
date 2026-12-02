/**
 * Uploaded files beside a repository (#33): an upload goes straight to the store and is looked at when it is
 * there; a submission names it by its sha256, and its run gets it as an input, with the steps that read it.
 * Without one, the run is as it always was.
 */
import { createHash } from 'node:crypto';
import { eq, like } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { submissions, uploads } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import { cleanUploads, MAX_UPLOADS, setUploadStore, uploadKey, type UploadStore } from '@/server/uploads';
import { decide } from '../../scripts/stand-in';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, makeVerifier, resetDatabase } from './helpers';

/** A store in memory. `put` is what the submitter's PUT would do. */
function memoryStore() {
  const objects = new Map<string, Uint8Array>();
  const placed: string[] = [];
  const store: UploadStore = {
    async place(key, file) {
      placed.push(key);
      return { url: `https://store.test/${key}`, headers: { 'content-length': String(file.bytes) } };
    },
    async size(key) {
      return objects.get(key)?.length ?? null;
    },
    async read(key, start, end) {
      return objects.get(key)?.subarray(start, end) ?? null;
    },
    async remove(key) {
      objects.delete(key);
    },
  };
  return { store, objects, placed };
}

/** A zstd frame header asking for a window of 2^`log`, then made-up bytes. */
const zstd = (log = 21, length = 100) => {
  const bytes = new Uint8Array(length);
  bytes.set([0x28, 0xb5, 0x2f, 0xfd, 0x00, (log - 10) << 3]);
  bytes.fill(7, 6);
  return bytes;
};
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const locator = (commitChar: string, files?: Record<string, string>) => ({
  git: { repoUrl: 'https://github.com/example/solution', commit: commitChar.repeat(40) },
  params: { module: 'Solution' },
  ...(files ? { files } : {}),
});

type Person = Awaited<ReturnType<typeof personWithToken>>;
let alice: Person;
let bob: Person;
let marketId: string;
let mem: ReturnType<typeof memoryStore>;

/** Uploads these bytes as `who`, and finishes the upload. */
async function upload(who: Person, bytes: Uint8Array) {
  const started = await api('POST', '/uploads', {
    token: who.token,
    body: { sha256: sha(bytes), bytes: bytes.length },
  });
  expect(started.status).toBe(201);
  mem.objects.set(uploadKey(who.account.id, sha(bytes)), bytes);
  const done = await api('POST', `/uploads/${started.body.id}/complete`, { token: who.token });
  expect(done.status).toBe(200);
  return done.body;
}

const submit = (who: Person, commitChar: string, files?: Record<string, string>) =>
  api('POST', `/markets/${marketId}/submissions`, { token: who.token, body: { locator: locator(commitChar, files) } });

async function runOf(submissionId: string) {
  const [run] = await db
    .select()
    .from(runs)
    .where(like(runs.subject, `submission:${submissionId}%`));
  return run;
}

beforeEach(async () => {
  await resetDatabase();
  mem = memoryStore();
  setUploadStore(mem.store);
  await makeVerifier('lean');
  const challenge = await makeChallenge('twin');
  alice = await personWithToken('alice');
  bob = await personWithToken('bob');
  const opened = await api('POST', '/markets', {
    token: alice.token,
    body: { challenge: challenge.slug, verifier: 'lean', dueAt: inDays(30) },
  });
  expect(opened.status).toBe(201);
  marketId = opened.body.id;
}, 60_000);

afterEach(() => setUploadStore(null));
afterAll(closePool);

describe('an upload', () => {
  it('goes straight to the store, signed for its bytes, and is ready once it is there', async () => {
    const bytes = zstd();
    const started = await api('POST', '/uploads', { token: alice.token, body: { sha256: sha(bytes), bytes: 100 } });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ status: 'pending', sha256: sha(bytes), bytes: 100, format: null });
    expect(started.body.put).toMatchObject({
      method: 'PUT',
      url: `https://store.test/uploads/${alice.account.id}/${sha(bytes)}`,
    });

    const early = await api('POST', `/uploads/${started.body.id}/complete`, { token: alice.token });
    expect(early).toMatchObject({ status: 409, body: { error: { code: 'not_uploaded' } } });

    mem.objects.set(uploadKey(alice.account.id, sha(bytes)), bytes);
    const done = await api('POST', `/uploads/${started.body.id}/complete`, { token: alice.token });
    expect(done.body).toMatchObject({ status: 'ready', format: 'zstd', windowBytes: 2 ** 21 });
    expect(done.body.put).toBeUndefined();

    // The same bytes again: there already.
    const again = await api('POST', '/uploads', { token: alice.token, body: { sha256: sha(bytes), bytes: 100 } });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: started.body.id, status: 'ready' });
    expect(again.body.put).toBeUndefined();
  });

  it('is its account’s only', async () => {
    const mine = await upload(alice, zstd());
    expect((await api('GET', `/uploads/${mine.id}`, { token: alice.token })).status).toBe(200);
    expect((await api('GET', `/uploads/${mine.id}`, { token: bob.token })).status).toBe(404);
    expect((await api('POST', `/uploads/${mine.id}/complete`, { token: bob.token })).status).toBe(404);
  });

  it('is refused when stored with another length, and deleted', async () => {
    const bytes = zstd();
    const started = await api('POST', '/uploads', { token: alice.token, body: { sha256: sha(bytes), bytes: 100 } });
    const key = uploadKey(alice.account.id, sha(bytes));
    mem.objects.set(key, bytes.subarray(0, 50));
    const done = await api('POST', `/uploads/${started.body.id}/complete`, { token: alice.token });
    expect(done).toMatchObject({ status: 422, body: { error: { code: 'upload_invalid' } } });
    expect(mem.objects.has(key)).toBe(false);
  });

  it('is limited in size and number', async () => {
    const big = await api('POST', '/uploads', {
      token: alice.token,
      body: { sha256: 'a'.repeat(64), bytes: 5_000_000_001 },
    });
    expect(big.status).toBe(400);
    for (let i = 0; i < MAX_UPLOADS; i++) {
      const res = await api('POST', '/uploads', {
        token: alice.token,
        body: { sha256: sha(zstd(21, 10 + i)), bytes: 10 },
      });
      expect(res.status).toBe(201);
    }
    const more = await api('POST', '/uploads', { token: alice.token, body: { sha256: 'b'.repeat(64), bytes: 10 } });
    expect(more).toMatchObject({ status: 429, body: { error: { code: 'too_many_uploads' } } });
    const put = (c: string, bytes: number) =>
      api('POST', '/uploads', { token: bob.token, body: { sha256: c.repeat(64), bytes } });
    for (const c of 'cdef0') expect((await put(c, 4_000_000_000)).status).toBe(201);
    expect((await put('1', 1)).body.error.code).toBe('too_many_uploads');
    // The same hash is the same upload: its new length counts, not both.
    expect((await put('0', 10)).status).toBe(201);
    expect((await put('1', 4_000_000_000)).status).toBe(429);
    expect((await put('1', 3_000_000_000)).status).toBe(201);
  });

  it('is unavailable where there is no store', async () => {
    setUploadStore(null);
    const res = await api('POST', '/uploads', { token: alice.token, body: { sha256: 'a'.repeat(64), bytes: 10 } });
    expect(res).toMatchObject({ status: 503, body: { error: { code: 'uploads_unavailable' } } });
  });
});

describe('a submission with an uploaded file', () => {
  it('runs the steps that read it, beside those that read the repository', async () => {
    const bytes = zstd();
    await upload(alice, bytes);
    const res = await submit(alice, 'b', { export: sha(bytes) });
    expect(res.status).toBe(201);
    expect(res.body.locator.files).toEqual({ export: sha(bytes) });
    const run = await runOf(res.body.id);
    expect(run.payload.inputs.export).toEqual({ key: uploadKey(alice.account.id, sha(bytes)), sha256: sha(bytes) });
    expect(run.payload.manifest.entrypoints.verify.steps.map((s) => s.name)).toEqual(['judge', 'judge_export']);
    expect(run.payload.params.submission).toMatchObject({ files: { export: { sha256: sha(bytes), bytes: 100 } } });
  });

  it('without one, runs as it always did', async () => {
    const res = await submit(alice, 'b');
    expect(res.status).toBe(201);
    expect(res.body.locator.files).toBeUndefined();
    const run = await runOf(res.body.id);
    expect(run.payload.inputs.export).toBeUndefined();
    expect(run.payload.manifest.entrypoints.verify.steps.map((s) => s.name)).toEqual(['judge']);
    expect(run.payload.manifest.entrypoints.verify.inputs).toEqual(['challenge', 'submission']);
  });

  it('is another submission than the same commit without it, or with another', async () => {
    const one = zstd(21, 100);
    const two = zstd(21, 101);
    await upload(alice, one);
    await upload(alice, two);
    const plain = await submit(alice, 'b');
    const withOne = await submit(alice, 'b', { export: sha(one) });
    const withTwo = await submit(alice, 'b', { export: sha(two) });
    const again = await submit(alice, 'b', { export: sha(one) });
    expect([plain.status, withOne.status, withTwo.status, again.status]).toEqual([201, 201, 201, 200]);
    expect(new Set([plain.body.id, withOne.body.id, withTwo.body.id]).size).toBe(3);
    expect(again.body.id).toBe(withOne.body.id);
  });

  it('names only the submitter’s own ready uploads', async () => {
    const bytes = zstd();
    await upload(alice, bytes);
    const theirs = await submit(bob, 'b', { export: sha(bytes) });
    expect(theirs).toMatchObject({ status: 422, body: { error: { code: 'not_uploaded' } } });
    const pending = zstd(21, 120);
    await api('POST', '/uploads', { token: bob.token, body: { sha256: sha(pending), bytes: 120 } });
    expect((await submit(bob, 'b', { export: sha(pending) })).body.error.code).toBe('not_uploaded');
    expect(await db.select().from(submissions)).toHaveLength(0);
  });

  it('takes only the files and formats the verifier declares', async () => {
    const bytes = zstd();
    await upload(alice, bytes);
    expect((await submit(alice, 'b', { other: sha(bytes) })).body.error.code).toBe('invalid_job');
    const gzip = new Uint8Array(100).fill(1);
    gzip.set([0x1f, 0x8b]);
    expect(await upload(alice, gzip)).toMatchObject({ format: 'bytes' });
    expect((await submit(alice, 'b', { export: sha(gzip) })).body.error.code).toBe('upload_invalid');
    // --long=31: more memory than the verifier's step may take.
    const wide = zstd(31);
    expect(await upload(alice, wide)).toMatchObject({ format: 'zstd', windowBytes: 2 ** 31 });
    expect((await submit(alice, 'b', { export: sha(wide) })).body.error.code).toBe('upload_invalid');
  });
});

describe('cleaning up', () => {
  const DAY = 86_400_000;

  it('deletes pending uploads after a day, and ready ones a week after their last use once decided', async () => {
    const used = zstd(21, 100);
    const unused = zstd(21, 101);
    await upload(alice, used);
    await upload(alice, unused);
    const pending = await api('POST', '/uploads', { token: alice.token, body: { sha256: 'a'.repeat(64), bytes: 10 } });
    const made = await submit(alice, 'b', { export: sha(used) });
    const now = Date.now();

    expect(await cleanUploads(db, new Date(now + DAY / 2))).toBe(0);
    expect(await cleanUploads(db, new Date(now + 2 * DAY))).toBe(1);
    expect((await api('GET', `/uploads/${pending.body.id}`, { token: alice.token })).status).toBe(404);

    // A week on: the unused one goes; the used one stays while its submission has no verdict.
    expect(await cleanUploads(db, new Date(now + 8 * DAY))).toBe(1);
    expect(mem.objects.has(uploadKey(alice.account.id, sha(unused)))).toBe(false);
    expect(mem.objects.has(uploadKey(alice.account.id, sha(used)))).toBe(true);

    await decide(db, made.body.id, { verdict: 'passed', reason: 'ok' });
    expect(await cleanUploads(db, new Date(now + 8 * DAY))).toBe(1);
    expect(mem.objects.size).toBe(0);
    expect(await db.select().from(uploads).where(eq(uploads.accountId, alice.account.id))).toHaveLength(0);
  });
});
