/** The compute wallet, queue and outbox (`server/compute`), against a real Postgres. */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPool } from '@/db';
import { applyGrants } from '@/db/grants';
import { accounts } from '@/db/schema';
import { cloudSpend, images, jobs, nodes, outbox, runs, steps, usageEntries, wallets } from '@/db/verify-schema';
import { Manifest, type Resources, type StepReport } from '@/lib/contract';
import {
  expire,
  failed,
  FREE_FAILURES_PER_DAY,
  firstSlice,
  heartbeat,
  HELD_FRESH_MS,
  lease as leaseJob,
  MAX_RETRIES,
  MIN_PAID_MS,
  OTHER_NODE_MS,
  PLATFORM_CAP_MICRO,
  pricePerHour,
  recordCloudSpend,
  report,
  reserveOf,
  RETRY_MS,
  SICK_FAILURES,
  SICK_MS,
  SLICE_MS,
  startRun,
  ENDS_KEPT,
  MAX_WARM_LEASED,
  WARM_CANDIDATES,
  WARM_WAIT_MS,
  type QueueOptions,
} from '@/server/compute/queue';
import { OPEN_RUNS, requireQuota } from '@/server/compute/quota';
import { charge, FREE_CAP_MICRO, FREE_PERIOD_MS, priceOf, refilled, topUp } from '@/server/compute/wallet';
import { closePool, db, makeTrader, resetDatabase } from './helpers';

const T0 = new Date(Date.UTC(2026, 10, 23, 12));
const at = (ms: number) => new Date(T0.getTime() + ms);
/** 2 minutes cost 8,000 micro-dollars. */
const PRICE = 240_000n;
const SLICE = 8_000n;

const sha = 'a'.repeat(64);
const FOUR: Resources = { cpus: 4, memoryMb: 16_384, diskMb: 1000 };
const step = (name: string, group: string, inputs: string[], more: object = {}) => ({
  name,
  group,
  image: `x/y@sha256:${sha}`,
  command: ['x'],
  inputs,
  limits: { pids: 10 },
  ...more,
});
const makeManifest = (verifySteps: unknown[], groups: Record<string, Resources>) =>
  Manifest.parse({
    version: 1,
    name: 'm',
    groups: Object.fromEntries(
      Object.entries(groups).map(([k, r]) => [k, { min: { cpus: 1, memoryMb: 64, diskMb: 1 }, default: r }]),
    ),
    entrypoints: { verify: { inputs: ['submission'], steps: verifySteps } },
  });
const ONE = makeManifest([step('judge', 'g', ['job.submission'], { check: true })], { g: FOUR });
const accepted = (name: string, status: 'accept' | 'reject' | 'decline' = 'accept'): StepReport => ({
  step: name,
  end: { kind: 'exited', code: 0 },
  outputs: [],
  verdict: { status, reason: 'r', message: '' },
});
const payloadOf = (manifest: Manifest) => ({ manifest, params: {}, inputs: {}, resources: {} });
const start = (
  tx: Parameters<typeof startRun>[0],
  accountId: string,
  subject: string,
  now: Date,
  manifest = ONE,
  resources?: Record<string, Resources>,
) => startRun(tx, { accountId, subject, entrypoint: 'verify', payload: payloadOf(manifest), resources }, now);

/** Starts a run of one step and returns its only job. */
async function add(accountId: string, subject: string = randomUUID(), now = T0) {
  const run = await start(db, accountId, subject, now);
  return (await db.select().from(jobs).where(eq(jobs.runId, run.id)))[0];
}
const lease = async (database: typeof db, node: string, options: Parameters<typeof leaseJob>[2]) =>
  (await leaseJob(database, node, options))?.job ?? null;
const complete = async (database: typeof db, id: string, no: number, _result: unknown, options: QueueOptions) =>
  (await report(database, id, no, [accepted('judge')], options)) === 'done';
const run = async (jobId: string) =>
  (
    await db
      .select()
      .from(runs)
      .where(eq(runs.id, (await job(jobId)).runId))
  )[0];
const job = async (id: string) => (await db.select().from(jobs).where(eq(jobs.id, id)))[0];
const wallet = async (id: string) => (await db.select().from(wallets).where(eq(wallets.accountId, id)))[0];
const failuresOf = async (id: string) => (await db.select().from(nodes).where(eq(nodes.id, id)))[0].failures;
const events = async () => (await db.select().from(outbox).orderBy(outbox.id)).map((o) => o.kind);

async function balance(accountId: string): Promise<bigint> {
  const w = await wallet(accountId);
  return w.freeMicro + w.paidMicro;
}

/** A wallet with exactly this much, and nothing refilled at T0. */
async function fund(accountId: string, free: bigint, credit = 0n): Promise<void> {
  await db.insert(wallets).values({ accountId, freeMicro: free, freeAt: T0, creditLimitMicro: credit });
  await db.insert(usageEntries).values({ accountId, kind: 'refill', freeMicro: free, paidMicro: 0n, createdAt: T0 });
}

/** Every wallet is the sum of its entries. */
async function expectBooksBalance(): Promise<void> {
  const { rows } = await db.execute(sql`
    select w.account_id from verify.wallets w
    left join verify.usage_entries e on e.account_id = w.account_id
    group by w.account_id, w.free_micro, w.paid_micro
    having w.free_micro <> coalesce(sum(e.free_micro), 0) or w.paid_micro <> coalesce(sum(e.paid_micro), 0)`);
  expect(rows).toEqual([]);
}

beforeEach(async () => {
  await resetDatabase();
  await addNodes();
});

async function addNodes() {
  const ids = ['n', 'old', 'new', ...Array.from({ length: 9 }, (_, i) => `n${i}`)];
  const far = new Date(Date.UTC(2100, 0));
  await db.insert(nodes).values(ids.map((id) => ({ id, tokenSha256: id, expiresAt: far, ...FOUR })));
}
afterAll(closePool);

describe('prices and refills', () => {
  it('rounds a price up', () => {
    expect(priceOf(SLICE_MS, PRICE)).toBe(SLICE);
    expect(priceOf(1, PRICE)).toBe(1n);
    expect(priceOf(0, PRICE)).toBe(0n);
  });

  it('refills an empty wallet over 30 days, and never beyond the cap', () => {
    expect(refilled(0n, T0, at(FREE_PERIOD_MS / 2)).free).toBe(FREE_CAP_MICRO / 2n);
    expect(refilled(0n, T0, at(FREE_PERIOD_MS)).free).toBe(FREE_CAP_MICRO);
    expect(refilled(0n, T0, at(10 * FREE_PERIOD_MS)).free).toBe(FREE_CAP_MICRO);
  });

  it('adds nothing when the clock goes backwards', () => {
    expect(refilled(5n, T0, at(-1000))).toEqual({ free: 5n, freeAt: T0 });
  });

  it('gives no more by looking often than by looking once, and loses at most a fraction', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 10_000_000 }), { minLength: 1, maxLength: 60 }), (steps) => {
        let state = { free: 0n, freeAt: T0 };
        let t = 0;
        for (const step of steps) state = refilled(state.free, state.freeAt, at((t += step)));
        const once = refilled(0n, T0, at(t)).free;
        expect(state.free <= once).toBe(true);
        expect(once - state.free <= 1n).toBe(true);
      }),
    );
  });
});

describe('wallets', () => {
  it('opens with the full free balance and books it', async () => {
    const id = randomUUID();
    await db.transaction((tx) => charge(tx, id, 0n, randomUUID(), T0));
    expect(await balance(id)).toBe(FREE_CAP_MICRO);
    await expectBooksBalance();
  });

  it('spends free before paid, and refuses what it cannot cover without changing anything', async () => {
    const id = randomUUID();
    await fund(id, 100n);
    await topUp(db, id, 50n, 'pay-1', T0);
    const split = await db.transaction((tx) => charge(tx, id, 120n, randomUUID(), T0));
    expect(split).toEqual({ free: 100n, paid: 20n });
    expect(await db.transaction((tx) => charge(tx, id, 31n, randomUUID(), T0))).toBeNull();
    expect(await balance(id)).toBe(30n);
    await expectBooksBalance();
  });

  it('books a payment once, also when it arrives many times at once', async () => {
    const id = randomUUID();
    const booked = await Promise.all(Array.from({ length: 8 }, () => topUp(db, id, 500n, 'pay-x', T0)));
    expect(booked.filter(Boolean)).toHaveLength(1);
    expect((await wallet(id)).paidMicro).toBe(500n);
    await expectBooksBalance();
  });

  it('pays as you go down to the credit limit and not a unit further', async () => {
    const id = randomUUID();
    await fund(id, 0n, 100n);
    expect(await db.transaction((tx) => charge(tx, id, 100n, randomUUID(), T0))).toEqual({ free: 0n, paid: 100n });
    expect((await wallet(id)).paidMicro).toBe(-100n);
    expect(await db.transaction((tx) => charge(tx, id, 1n, randomUUID(), T0))).toBeNull();
  });

  it('refuses a negative top-up or charge', async () => {
    await expect(topUp(db, randomUUID(), -1n, 'n')).rejects.toThrow('positive');
    await expect(db.transaction((tx) => charge(tx, randomUUID(), -1n, randomUUID(), T0))).rejects.toThrow('negative');
  });
});

describe('leasing', () => {
  it('hands jobs out in order, each once, to many nodes at once', async () => {
    const account = randomUUID();
    const made = [];
    for (let i = 0; i < 6; i++) made.push((await add(account)).id);
    const got = await Promise.all(Array.from({ length: 9 }, (_, i) => lease(db, `n${i}`, { now: T0 })));
    expect(
      got
        .filter(Boolean)
        .map((j) => j!.id)
        .sort(),
    ).toEqual([...made].sort());
    const next = await add(account);
    const last = await add(account);
    expect((await lease(db, 'n', { now: T0 }))?.id).toBe(next.id);
    expect((await lease(db, 'n', { now: T0 }))?.id).toBe(last.id);
    await expectBooksBalance();
  });

  it('queues a subject once', async () => {
    const account = randomUUID();
    const a = await add(account, 'submission:1');
    expect((await add(account, 'submission:1')).id).toBe(a.id);
  });

  it('charges one slice to start, not the whole job', async () => {
    const account = randomUUID();
    await fund(account, SLICE);
    const { id } = await add(account);
    expect((await lease(db, 'n', { now: T0 }))?.paidUntil).toEqual(at(SLICE_MS));
    expect(await balance(account)).toBe(0n);
    expect((await job(id)).leaseNo).toBe(1);
  });

  it('ends a job nobody can pay for, and goes on to the next', async () => {
    const poor = randomUUID();
    await fund(poor, SLICE - 1n);
    const skipped = await add(poor);
    const next = await add(randomUUID());
    expect((await lease(db, 'n', { now: T0 }))?.id).toBe(next.id);
    expect((await run(skipped.id)).result).toEqual({ outcome: 'quota_exhausted' });
    expect(await events()).toEqual(['run.done']);
    expect(await balance(poor)).toBe(SLICE - 1n);
  });

  it('starts nothing at the platform cap, keeps jobs queued, and goes on next month', async () => {
    const { id } = await add(randomUUID());
    await recordCloudSpend(db, 60n, T0);
    await recordCloudSpend(db, 40n, T0);
    expect(await lease(db, 'n', { now: T0, platformCapMicro: 100n })).toBeNull();
    expect((await job(id)).status).toBe('queued');
    expect((await lease(db, 'n', { now: new Date(Date.UTC(2026, 11, 1)), platformCapMicro: 100n }))?.id).toBe(id);
  });

  it('lets a running job go on at the platform cap', async () => {
    await add(randomUUID());
    const j = await lease(db, 'n', { now: T0 });
    await recordCloudSpend(db, 10n ** 12n, T0);
    expect(await heartbeat(db, j!.id, 1, { now: at(60_000) })).toEqual(at(60_000 + SLICE_MS));
  });
});

describe('running', () => {
  const begin = async (free = FREE_CAP_MICRO) => {
    const account = randomUUID();
    await fund(account, free);
    await add(account);
    const j = await lease(db, 'n', { now: T0 });
    return { account, id: j!.id };
  };

  it('charges exactly the time used, however long it runs', async () => {
    const { account, id } = await begin();
    for (let m = 1; m <= 60; m++) expect(await heartbeat(db, id, 1, { now: at(m * 60_000) })).not.toBeNull();
    expect(await complete(db, id, 1, { ok: true }, { now: at(3_600_000) })).toBe(true);
    const { rows } = await db.execute(
      sql`select -sum(free_micro + paid_micro) as used from verify.usage_entries where kind in ('charge','refund') and account_id = ${account}`,
    );
    expect(BigInt(rows[0].used as string)).toBe(PRICE);
    expect(await events()).toEqual(['run.done']);
    await expectBooksBalance();
  });

  it('stops when the quota is spent, keeps the charge, and never goes below zero', async () => {
    const { account, id } = await begin(SLICE + 10n);
    expect(await heartbeat(db, id, 1, { now: at(60_000) })).toEqual(at(SLICE_MS));
    expect(await expire(db, { now: at(SLICE_MS - 1) })).toBe(0);
    expect(await expire(db, { now: at(SLICE_MS) })).toBe(1);
    expect(await run(id)).toMatchObject({ status: 'done', result: { outcome: 'quota_exhausted' } });
    expect((await balance(account)) < SLICE).toBe(true);
    expect((await wallet(account)).paidMicro).toBe(0n);
    await expectBooksBalance();
  });

  it('accepts a result from the last paid moments of a job out of quota', async () => {
    const { id } = await begin(SLICE);
    await heartbeat(db, id, 1, { now: at(60_000) });
    expect(await complete(db, id, 1, { ok: true }, { now: at(SLICE_MS - 1) })).toBe(true);
    expect((await run(id)).result).toMatchObject({ outcome: 'ran', verdict: 'passed' });
  });

  it('goes on after a top-up while out of quota', async () => {
    const { account, id } = await begin(SLICE);
    await heartbeat(db, id, 1, { now: at(60_000) });
    await topUp(db, account, 100_000n, 'p', at(70_000));
    expect(await heartbeat(db, id, 1, { now: at(80_000) })).toEqual(at(80_000 + SLICE_MS));
    expect((await job(id)).exhausted).toBe(false);
  });

  it('charges a repeated heartbeat only once', async () => {
    const { account, id } = await begin();
    await Promise.all(Array.from({ length: 6 }, () => heartbeat(db, id, 1, { now: at(60_000) })));
    const w = await wallet(account);
    const { rows } = await db.execute(
      sql`select -sum(free_micro) as used from verify.usage_entries where kind = 'charge' and account_id = ${account}`,
    );
    expect(BigInt(rows[0].used as string)).toBe(SLICE + SLICE / 2n);
    expect(w.paidMicro).toBe(0n);
  });

  it('refunds paid money first, and never more than the job charged', async () => {
    const account = randomUUID();
    await fund(account, 3_000n);
    await topUp(db, account, 10_000n, 'p', T0);
    await add(account);
    const j = await lease(db, 'n', { now: T0 });
    expect((await wallet(account)).paidMicro).toBe(5_000n);
    await failed(db, j!.id, 1, { now: T0 });
    expect(await wallet(account)).toMatchObject({ freeMicro: 3_000n, paidMicro: 10_000n });
    await expectBooksBalance();
  });
});

describe('our failures', () => {
  it('refunds a lost node in full and runs the job again, refusing the old node', async () => {
    const account = randomUUID();
    await fund(account, FREE_CAP_MICRO);
    const { id } = await add(account);
    await lease(db, 'old', { now: T0 });
    expect(await expire(db, { now: at(SLICE_MS) })).toBe(1);
    expect(await balance(account)).toBe(FREE_CAP_MICRO);
    expect(await lease(db, 'new', { now: at(SLICE_MS + RETRY_MS - 1) })).toBeNull();
    expect((await lease(db, 'new', { now: at(SLICE_MS + RETRY_MS) }))?.leaseNo).toBe(2);

    const late = { now: at(SLICE_MS + RETRY_MS + 1) };
    expect(await heartbeat(db, id, 1, late)).toBeNull();
    expect(await complete(db, id, 1, 'forged', late)).toBe(false);
    expect(await failed(db, id, 1, late)).toBe(false);
    expect(await complete(db, id, 2, 'real', late)).toBe(true);
    expect((await run(id)).result).toMatchObject({ verdict: 'passed' });
  });

  it('takes a report after the paid time, as long as nobody else has the job', async () => {
    const { id } = await add(randomUUID());
    await lease(db, 'n', { now: T0 });
    expect(await heartbeat(db, id, 1, { now: at(SLICE_MS) })).toBeNull();
    await expire(db, { now: at(SLICE_MS) });
    expect(await job(id)).toMatchObject({ status: 'queued', failures: 1, expired: true });
    expect(await complete(db, id, 1, { ok: true }, { now: at(SLICE_MS + 60_000) })).toBe(true);
    expect(await job(id)).toMatchObject({ status: 'done', failures: 0, expired: false });
    expect((await run(id)).result).toMatchObject({ outcome: 'ran', verdict: 'passed' });
    expect(await complete(db, id, 1, { ok: true }, { now: at(SLICE_MS + 60_001) })).toBe(false);
    // It ran after all, so it isn't free.
    const { rows } = await db.execute(
      sql`select -sum(free_micro + paid_micro) as used from verify.usage_entries where job_id = ${id}`,
    );
    expect(BigInt(rows[0].used as string)).toBe(SLICE);
    await expectBooksBalance();
  });

  it('counts a late report that makes no sense once, as the lease that ran out was counted already', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { id } = await add(randomUUID());
    await lease(db, 'n', { now: T0 });
    await expire(db, { now: at(SLICE_MS) });
    expect(await report(db, id, 1, [accepted('nope')], { now: at(SLICE_MS + 1) })).toBe('again');
    expect(await job(id)).toMatchObject({ status: 'queued', failures: 1 });
  });

  it('takes no late report of a job its node gave up', async () => {
    const { id } = await add(randomUUID());
    await lease(db, 'n', { now: T0 });
    await failed(db, id, 1, { now: T0 });
    expect(await complete(db, id, 1, { ok: true }, { now: at(1) })).toBe(false);
  });

  it('tries a job on another node first, and later on the same', async () => {
    const { id } = await add(randomUUID());
    await lease(db, 'n', { now: T0 });
    await failed(db, id, 1, { now: T0 });
    expect(await lease(db, 'n', { now: at(RETRY_MS) })).toBeNull();
    expect((await lease(db, 'n1', { now: at(RETRY_MS) }))?.leaseNo).toBe(2);
    await failed(db, id, 2, { now: at(RETRY_MS) });
    expect(await lease(db, 'n1', { now: at(2 * RETRY_MS) })).toBeNull();
    expect(await lease(db, 'n', { now: at(3 * RETRY_MS - 1) })).toBeNull();
    expect((await lease(db, 'n', { now: at(3 * RETRY_MS) }))?.leaseNo).toBe(3);
    await failed(db, id, 3, { now: at(3 * RETRY_MS) });
    expect((await lease(db, 'n', { now: at(7 * RETRY_MS + OTHER_NODE_MS) }))?.leaseNo).toBe(4);
  });

  it('gives a node that fails what others don’t none for a while, and tells operators each time', async () => {
    let from = 0;
    for (const bench of [1, 2]) {
      for (let i = 0; i < SICK_FAILURES; i++) {
        const { id } = await add(randomUUID());
        expect((await lease(db, 'n', { now: at(from) }))?.id).toBe(id);
        await failed(db, id, 1, { now: at(from) });
        from += RETRY_MS;
        await lease(db, `n${i}`, { now: at(from) });
        await complete(db, id, 2, { ok: true }, { now: at(from) });
      }
      const { id } = await add(randomUUID());
      expect(await lease(db, 'n', { now: at(from) })).toBeNull();
      expect((await lease(db, 'n1', { now: at(from) }))?.id).toBe(id);
      await complete(db, id, 1, { ok: true }, { now: at(from) });
      expect((await events()).filter((e) => e === 'node.failing')).toHaveLength(bench);
      from += SICK_MS;
    }
  });

  it('counts a lost lease too, once the job ends well elsewhere', async () => {
    const { id } = await add(randomUUID());
    await lease(db, 'n', { now: T0 });
    await expire(db, { now: at(SLICE_MS) });
    const now = at(SLICE_MS + RETRY_MS);
    await lease(db, 'n1', { now });
    await complete(db, id, 2, { ok: true }, { now });
    expect(await failuresOf('n')).toBe(1);
    expect((await job(id)).failedOn).toEqual([]);
  });

  it('counts nothing when the job doesn’t end well elsewhere either', async () => {
    const { id } = await add(randomUUID());
    await lease(db, 'n', { now: T0 });
    await failed(db, id, 1, { now: T0 });
    await lease(db, 'n1', { now: at(RETRY_MS) });
    const died: StepReport = { step: 'judge', end: { kind: 'limit', limit: 'disk' }, outputs: [] };
    expect(await report(db, id, 2, [died], { now: at(RETRY_MS) })).toBe('done');
    expect(await failuresOf('n')).toBe(0);
  });

  it('counts nothing against nodes for a job that fails everywhere', async () => {
    const { id } = await add(randomUUID());
    for (let n = 1; n <= MAX_RETRIES + 1; n++) {
      const now = at(n * OTHER_NODE_MS * 2);
      await lease(db, `n${n % 2}`, { now });
      await failed(db, id, n, { now });
    }
    expect((await job(id)).status).toBe('stalled');
    expect((await db.select().from(nodes)).every((n) => n.failures === 0)).toBe(true);
    expect(await events()).toEqual(['run.stalled']);
  });

  it('refuses new runs of the free quota once the month’s reserve is reached, and runs what was accepted', async () => {
    const [free, paying] = [randomUUID(), randomUUID()];
    await fund(free, 1_000_000n);
    await fund(paying, 0n);
    await topUp(db, paying, 1_000_000n, 'p', T0);
    const [a, b] = [await add(free), await add(paying)];
    const month = new Date().toISOString().slice(0, 7);
    await db
      .insert(cloudSpend)
      .values([
        { month, spentMicro: reserveOf(PLATFORM_CAP_MICRO) },
        ...(month === '2026-11' ? [] : [{ month: '2026-11', spentMicro: reserveOf(PLATFORM_CAP_MICRO) }]),
      ]);
    await expect(requireQuota(free, ONE, db)).rejects.toMatchObject({ status: 503, code: 'budget_exhausted' });
    await expect(requireQuota(paying, ONE, db)).resolves.toBeUndefined();
    const got = [await lease(db, 'n', { now: T0 }), await lease(db, 'n1', { now: T0 })];
    expect(got.map((j) => j?.runId).sort()).toEqual([a.runId, b.runId].sort());
    await expectBooksBalance();
  });

  it('keeps its place in the queue', async () => {
    const account = randomUUID();
    const first = await add(account);
    await add(account);
    await lease(db, 'n', { now: T0 });
    await failed(db, first.id, 1, { now: T0 });
    expect((await lease(db, 'n1', { now: at(RETRY_MS) }))?.id).toBe(first.id);
  });

  it('stalls after the last retry, free of charge, with one event', async () => {
    const account = randomUUID();
    await fund(account, FREE_CAP_MICRO);
    const { id } = await add(account);
    for (let n = 1; n <= MAX_RETRIES + 1; n++) {
      await lease(db, `n${n}`, { now: at(n * 600_000) });
      await failed(db, id, n, { now: at(n * 600_000) });
    }
    expect((await job(id)).status).toBe('stalled');
    expect(await lease(db, 'n', { now: T0 })).toBeNull();
    expect(await balance(account)).toBe(FREE_CAP_MICRO);
    expect(await events()).toEqual(['run.stalled']);
  });

  it('records one end when many reports and sweeps race', async () => {
    const { id } = await add(randomUUID());
    await lease(db, 'n', { now: T0 });
    const ended = await Promise.all(Array.from({ length: 6 }, (_, i) => complete(db, id, 1, i, { now: at(1000) })));
    expect(ended.filter(Boolean)).toHaveLength(1);
    expect(await events()).toEqual(['run.done']);
    await expectBooksBalance();
  });
});

describe('any sequence of events', () => {
  it('keeps the books balanced and no wallet below zero', async () => {
    const step = fc.record({
      what: fc.constantFrom('add', 'lease', 'beat', 'complete', 'fail', 'expire', 'topup'),
      who: fc.integer({ min: 0, max: 2 }),
      wait: fc.integer({ min: 0, max: 150_000 }),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 5, maxLength: 40 }), async (steps) => {
        await resetDatabase();
        await addNodes();
        const accountsList = [randomUUID(), randomUUID(), randomUUID()];
        for (const a of accountsList) await fund(a, 20_000n);
        let t = 0;
        let payments = 0;
        for (const { what, who, wait } of steps) {
          const now = at((t += wait));
          const running = await db.select().from(jobs).where(eq(jobs.status, 'leased'));
          const j = running[who % Math.max(1, running.length)];
          if (what === 'add') await add(accountsList[who], randomUUID(), now);
          else if (what === 'lease') await lease(db, 'n', { now });
          else if (what === 'expire') await expire(db, { now });
          else if (what === 'topup') await topUp(db, accountsList[who], 3_000n, `p${payments++}`, now);
          else if (j && what === 'beat') await heartbeat(db, j.id, j.leaseNo, { now });
          else if (j && what === 'complete') await complete(db, j.id, j.leaseNo, {}, { now });
          else if (j && what === 'fail') await failed(db, j.id, j.leaseNo, { now });
          await expectBooksBalance();
        }
        for (const w of await db.select().from(wallets))
          expect(w.freeMicro >= 0n && w.freeMicro <= FREE_CAP_MICRO && w.paidMicro >= 0n).toBe(true);
      }),
      { numRuns: 25 },
    );
  });
});

describe('groups', () => {
  const out = (name: string) => ({ outputs: [{ name, maxBytes: 10 }] });
  /** build → (left, right) → last */
  const DIAMOND = makeManifest(
    [
      step('build', 'a', ['job.submission'], { ...out('o'), rejectOnFailure: 'build_failed' }),
      step('left', 'b', ['build.o'], { check: true }),
      step('right', 'c', ['build.o'], { check: true }),
      step('last', 'd', ['build.o', 'job.submission'], { check: true }),
    ],
    { a: FOUR, b: FOUR, c: { cpus: 1, memoryMb: 1000, diskMb: 10 }, d: { cpus: 2, memoryMb: 1000, diskMb: 10 } },
  );
  const built: StepReport = {
    step: 'build',
    end: { kind: 'exited', code: 0 },
    outputs: [{ name: 'o', sha256: sha, bytes: 1 }],
  };
  const jobsOf = async (runId: string) =>
    Object.fromEntries((await db.select().from(jobs).where(eq(jobs.runId, runId))).map((j) => [j.group, j]));
  const getRun = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0];
  async function begin(manifest = DIAMOND) {
    const account = randomUUID();
    await fund(account, FREE_CAP_MICRO);
    return { account, run: await start(db, account, randomUUID(), T0, manifest) };
  }
  async function build(runId: string, reports = [built]) {
    const j = (await lease(db, 'n', { now: T0 }))!;
    expect(j.group).toBe('a');
    expect(await report(db, j.id, 1, reports, { now: at(1000) })).toBe('done');
    return jobsOf(runId);
  }

  it('queues a group only when those it reads from are finished, then all of them', async () => {
    const { run } = await begin();
    expect(Object.keys(await jobsOf(run.id))).toEqual(['a']);
    expect(Object.keys(await build(run.id)).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect((await getRun(run.id)).status).toBe('running');
  });

  it('gives a node the reports of earlier groups, and links each step to its job', async () => {
    const { run } = await begin();
    const made = await build(run.id);
    const leased = await leaseJob(db, 'n', { now: at(2000) });
    expect(leased?.reports).toEqual([built]);
    const rows = await db.select().from(steps).where(eq(steps.runId, run.id));
    expect(rows.find((s) => s.name === 'right')?.jobId).toBe(made.c.id);
  });

  it('runs groups in parallel, and decides once when the last one ends', async () => {
    const { run } = await begin();
    await build(run.id);
    const held = await Promise.all(
      ['n0', 'n1', 'n2'].map(async (n) => {
        for (;;) {
          const j = await lease(db, n, { now: at(2000) });
          if (j) return j;
        }
      }),
    );
    expect(new Set(held.map((j) => j.group)).size).toBe(3);
    const name: Record<string, string> = { b: 'left', c: 'right', d: 'last' };
    await Promise.all(held.map((j) => report(db, j.id, 1, [accepted(name[j.group])], { now: at(3000) })));
    expect(await getRun(run.id)).toMatchObject({ status: 'done', result: { verdict: 'passed' } });
    expect(await events()).toEqual(['run.done']);
    await expectBooksBalance();
  });

  it('charges every group by what it runs on', async () => {
    const { account, run } = await begin();
    const made = await build(run.id);
    expect(made.c.pricePerHourMicro).toBe(60_000n);
    expect(made.d.pricePerHourMicro).toBe(120_000n);
    const before = await balance(account);
    await lease(db, 'n', { now: at(1000) });
    expect(before - (await balance(account))).toBe(SLICE);
  });

  it('ends at the first rejection: waiting groups never run, and running ones are stopped and refunded', async () => {
    const { account, run } = await begin();
    await build(run.id);
    const b = (await lease(db, 'n0', { now: at(2000) }))!;
    const c = (await lease(db, 'n1', { now: at(2000) }))!;
    await report(db, b.id, 1, [accepted('left', 'reject')], { now: at(2000) });
    expect((await getRun(run.id)).result).toMatchObject({ verdict: 'rejected' });
    const made = await jobsOf(run.id);
    expect([made.c.status, made.d.status]).toEqual(['cancelled', 'cancelled']);
    expect(await heartbeat(db, c.id, 1, { now: at(2500) })).toBeNull();
    expect(await report(db, c.id, 1, [accepted('right')], { now: at(2500) })).toBe('lost');
    expect(await lease(db, 'n', { now: at(3000) })).toBeNull();
    expect(await events()).toEqual(['run.done']);
    // A run costs a minute, however short its jobs were; the minute isn't paid again for each.
    const used = priceOf(MIN_PAID_MS, PRICE);
    expect(await balance(account)).toBeGreaterThanOrEqual(FREE_CAP_MICRO - used);
    expect(await balance(account)).toBeLessThan(FREE_CAP_MICRO - used + 200n);
    await expectBooksBalance();
  });

  it('rejects a failed build without starting what reads from it', async () => {
    const { run } = await begin();
    const made = await build(run.id, [{ ...built, end: { kind: 'exited', code: 1 }, outputs: [] }]);
    expect(Object.keys(made)).toEqual(['a']);
    expect((await getRun(run.id)).result).toMatchObject({ verdict: 'rejected', reason: 'build_failed' });
  });

  it("couldn't finish when a build makes nothing, without leaving the run open", async () => {
    const { run } = await begin();
    await build(run.id, [{ ...built, outputs: [] }]);
    expect(await getRun(run.id)).toMatchObject({ status: 'done', result: { verdict: 'couldnt_finish' } });
  });

  it('repeats only the group that failed on our side', async () => {
    const { run } = await begin();
    await build(run.id);
    const b = (await lease(db, 'n', { now: at(2000) }))!;
    await failed(db, b.id, 1, { now: at(2500) });
    const made = await jobsOf(run.id);
    expect([made.a.status, made.b.status, made.b.failures]).toEqual(['done', 'queued', 1]);
  });

  it('stalls the whole run when one group fails too often', async () => {
    const { run } = await begin();
    await build(run.id);
    for (let n = 1; n <= MAX_RETRIES + 1; n++) {
      const now = at(2000 + n * 600_000);
      const b = (await lease(db, `n${n}`, { now }))!;
      expect(b.group).toBe('b');
      await failed(db, b.id, n, { now });
    }
    expect((await getRun(run.id)).status).toBe('stalled');
    expect(await lease(db, 'n', { now: at(3000) })).toBeNull();
    expect(await events()).toEqual(['run.stalled']);
  });

  it('ends the run when the wallet is empty in any group', async () => {
    const { account, run } = await begin();
    await build(run.id);
    await lease(db, 'n', { now: at(2000) });
    await db
      .update(wallets)
      .set({ freeMicro: 0n, freeAt: at(2000) })
      .where(eq(wallets.accountId, account));
    expect(await lease(db, 'n', { now: at(2000) })).toBeNull();
    expect((await getRun(run.id)).result).toEqual({ outcome: 'quota_exhausted' });
    expect((await jobsOf(run.id)).b.status).toBe('cancelled');
  });

  it('keeps the run’s minute when it ends by a rejection while another job runs', async () => {
    const twin = makeManifest(
      [step('left', 'b', ['job.submission'], { check: true }), step('right', 'c', ['job.submission'], { check: true })],
      { b: FOUR, c: FOUR },
    );
    const { account, run } = await begin(twin);
    const b = (await lease(db, 'n0', { now: T0 }))!;
    await lease(db, 'n1', { now: T0 });
    await report(db, b.id, 1, [accepted('left', 'reject')], { now: at(150) });
    expect((await getRun(run.id)).result).toMatchObject({ verdict: 'rejected' });
    expect(FREE_CAP_MICRO - (await balance(account))).toBe(priceOf(MIN_PAID_MS, PRICE));
    await expectBooksBalance();
  });

  it('keeps a minute at the run’s highest price, whichever group ends it', async () => {
    const SMALL: Resources = { cpus: 1, memoryMb: 2048, diskMb: 1000 };
    expect(pricePerHour(SMALL)).toBeLessThan(PRICE);
    for (const [ender, group] of [
      ['left', 'b'],
      ['right', 'c'],
    ] as const) {
      const mixed = makeManifest(
        [
          step('left', 'b', ['job.submission'], { check: true }),
          step('right', 'c', ['job.submission'], { check: true }),
        ],
        { b: FOUR, c: SMALL },
      );
      const { account, run } = await begin(mixed);
      const held = [(await lease(db, 'n0', { now: T0 }))!, (await lease(db, 'n1', { now: T0 }))!];
      const ends = held.find((j) => j.group === group)!;
      await report(db, ends.id, 1, [accepted(ender, 'reject')], { now: at(150) });
      expect((await getRun(run.id)).result).toMatchObject({ verdict: 'rejected' });
      expect(FREE_CAP_MICRO - (await balance(account)), ender).toBe(priceOf(MIN_PAID_MS, PRICE));
      await expectBooksBalance();
    }
  });

  it('keeps a minute at the price of what ran, not of a dearer group cancelled before it started', async () => {
    const SMALL: Resources = { cpus: 1, memoryMb: 2048, diskMb: 1000 };
    const mixed = makeManifest(
      [step('left', 'b', ['job.submission'], { check: true }), step('right', 'c', ['job.submission'], { check: true })],
      { b: FOUR, c: SMALL },
    );
    const { account, run } = await begin(mixed);
    // The dear one waits, and never starts.
    const made = await jobsOf(run.id);
    await db
      .update(jobs)
      .set({ retryAt: at(3_600_000) })
      .where(eq(jobs.id, made.b.id));
    const cheap = (await lease(db, 'n0', { now: T0 }))!;
    expect(cheap.group).toBe('c');
    await report(db, cheap.id, 1, [accepted('right', 'reject')], { now: at(150) });
    expect((await getRun(run.id)).result).toMatchObject({ verdict: 'rejected' });
    expect((await jobsOf(run.id)).b.startedAt).toBeNull();
    expect(FREE_CAP_MICRO - (await balance(account))).toBe(priceOf(MIN_PAID_MS, pricePerHour(SMALL)));
    await expectBooksBalance();
  });

  it('keeps a minute at the price of what ran, not of a dearer group given back in full for no room', async () => {
    const SMALL: Resources = { cpus: 1, memoryMb: 2048, diskMb: 1000 };
    const mixed = makeManifest(
      [step('left', 'b', ['job.submission'], { check: true }), step('right', 'c', ['job.submission'], { check: true })],
      { b: FOUR, c: SMALL },
    );
    const { account, run } = await begin(mixed);
    const held = [(await lease(db, 'n0', { now: T0 }))!, (await lease(db, 'n1', { now: T0 }))!];
    const dear = held.find((j) => j.group === 'b')!;
    const cheap = held.find((j) => j.group === 'c')!;
    expect(await failed(db, dear.id, 1, { now: at(100), cause: 'no_room' })).toBe(true);
    await report(db, cheap.id, 1, [accepted('right', 'reject')], { now: at(150) });
    expect((await getRun(run.id)).result).toMatchObject({ verdict: 'rejected' });
    expect(FREE_CAP_MICRO - (await balance(account))).toBe(priceOf(MIN_PAID_MS, pricePerHour(SMALL)));
    await expectBooksBalance();
  });

  it('refuses reports of another group, missing steps and outputs it may not have', async () => {
    const { run } = await begin();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [n, reports] of [
      [1, [accepted('left')]],
      [2, []],
      [3, [{ ...built, outputs: [{ name: 'o', sha256: sha, bytes: 11 }] }]],
    ] as [number, StepReport[]][]) {
      const now = at(n * 600_000);
      const j = (await lease(db, `n${n}`, { now }))!;
      expect(await report(db, j.id, n, reports, { now })).toBe('again');
    }
    expect((await jobsOf(run.id)).a.failures).toBe(3);
  });

  it('serves the account with the least running first', async () => {
    const [many, one] = [randomUUID(), randomUUID()];
    for (let i = 0; i < 4; i++) await add(many);
    await add(one);
    const order = [];
    for (let i = 0; i < 5; i++)
      order.push((await lease(db, `n${i}`, { now: T0 }))!.accountId === many ? 'many' : 'one');
    expect(order).toEqual(['many', 'one', 'many', 'many', 'many']);
  });

  it('lets an account have so many open runs', async () => {
    const account = randomUUID();
    for (let i = 0; i < OPEN_RUNS - 1; i++) await add(account);
    await expect(requireQuota(account, ONE, db)).resolves.toBeUndefined();
    await add(account);
    await expect(requireQuota(account, ONE, db)).rejects.toMatchObject({ status: 429, code: 'too_many_runs' });
    await expect(requireQuota(randomUUID(), ONE, db)).resolves.toBeUndefined();
  });

  it('takes an account’s own limit on open runs from the database; none for null (#249)', async () => {
    const { id } = await makeTrader('seeder');
    for (let i = 0; i < 2; i++) await add(id);
    await db.update(accounts).set({ maxOpenRuns: 2 }).where(eq(accounts.id, id));
    await expect(requireQuota(id, ONE, db)).rejects.toMatchObject({ status: 429, code: 'too_many_runs' });
    await db.update(accounts).set({ maxOpenRuns: null }).where(eq(accounts.id, id));
    for (let i = 0; i < OPEN_RUNS; i++) await add(id);
    await expect(requireQuota(id, ONE, db)).resolves.toBeUndefined();
  });

  it('refunds a lost node like any failure of ours: the first time, and for a few jobs a day', async () => {
    const account = randomUUID();
    await fund(account, 1_000_000n);
    const lose = async (id: string, from: number) => {
      const held = (await lease(db, 'n', { now: at(from) }))!;
      expect(held.id).toBe(id);
      await expire(db, { now: at(from + 10 * 60_000) });
    };
    for (let i = 0; i < FREE_FAILURES_PER_DAY; i++) {
      const j = await add(account);
      await lose(j.id, 0);
      await db.update(jobs).set({ status: 'cancelled' }).where(eq(jobs.id, j.id));
    }
    expect(await balance(account)).toBe(1_000_000n);
    const last = await add(account);
    await lose(last.id, 0);
    expect(await balance(account)).toBe(1_000_000n - SLICE);
    await expectBooksBalance();
  });

  it('doesn’t refund more failures because they come at once, nor more than so much of one', async () => {
    const account = randomUUID();
    await fund(account, 1_000_000n);
    const many = [];
    for (let i = 0; i < 12; i++) many.push(await add(account));
    for (const [i] of many.entries()) await lease(db, `n${i % 9}`, { now: T0 });
    const ended = await Promise.all(many.map((j) => failed(db, j.id, 1, { now: at(1000) })));
    expect(ended).toEqual(many.map(() => true));
    // All but the free ones paid for a second.
    const paid = 1_000_000n - (await balance(account));
    expect(paid).toBe(BigInt(12 - FREE_FAILURES_PER_DAY) * priceOf(1000, PRICE));

    await db.update(jobs).set({ status: 'cancelled' });
    const long = randomUUID();
    await fund(long, 1_000_000n);
    const j = await add(long);
    await lease(db, 'n', { now: T0 });
    for (let m = 1; m <= 90; m++) await heartbeat(db, j.id, 1, { now: at(m * 60_000) });
    await failed(db, j.id, 1, { now: at(90 * 60_000) });
    // The rest of it, less what refilled meanwhile; each slice is rounded up.
    const rest = priceOf(70 * 60_000, PRICE) - (1_000_000n - (await balance(long)));
    expect(rest > -200n && rest < 2_200n).toBe(true);
    await expectBooksBalance();
  });

  it('gives a node only what fits it, and doesn’t wait for what doesn’t', async () => {
    await db
      .insert(nodes)
      .values({ id: 'small', tokenSha256: 's', expiresAt: at(1e9), cpus: 1, memoryMb: 2000, diskMb: 100 });
    const { run } = await begin();
    expect(await lease(db, 'small', { now: T0 })).toBeNull();
    await build(run.id);
    expect((await lease(db, 'small', { now: at(1500) }))?.group).toBe('c');
    expect(await lease(db, 'unknown', { now: at(1500) })).toBeNull();
  });

  it('takes more than the default, and refuses less than the minimum', async () => {
    const account = randomUUID();
    const eight = { cpus: 8, memoryMb: 1000, diskMb: 10 };
    const bigger = await start(db, account, 'bigger', T0, ONE, { g: eight });
    expect((await jobsOf(bigger.id)).g).toMatchObject({ resources: eight, pricePerHourMicro: 480_000n });
    await expect(start(db, account, 'less', T0, ONE, { g: { ...eight, memoryMb: 10 } })).rejects.toThrow('needs more');
    expect(pricePerHour({ cpus: 1, memoryMb: 16_385, diskMb: 1 })).toBe(300_000n);
    expect(firstSlice({ entrypoint: 'verify', payload: payloadOf(DIAMOND) })).toBe(SLICE);
  });

  it('fans out over a list: each item is a job of its own, and the run ends when all are done', async () => {
    const fan = makeManifest(
      [
        step('list', 'a', ['job.submission'], { outputs: [{ name: 'items', maxBytes: 100, json: true }] }),
        step('dep', 'b', ['job.submission'], { ...out('o'), forEach: { list: 'list.items', max: 4 } }),
        step('last', 'c', ['dep.o'], { check: true }),
      ],
      { a: FOUR, b: FOUR, c: FOUR },
    );
    const { run } = await begin(fan);
    const list = (await lease(db, 'n', { now: T0 }))!;
    const value = [{ needs: [] }, { needs: [] }, { needs: [0, 1] }];
    const items: StepReport = {
      step: 'list',
      end: { kind: 'exited', code: 0 },
      outputs: [{ name: 'items', sha256: sha, bytes: 9, value }],
    };
    expect(await report(db, list.id, 1, [items], { now: T0 })).toBe('done');
    expect(Object.keys(await jobsOf(run.id)).sort()).toEqual(['a', 'b-0', 'b-1']);
    const made = (i: number): StepReport => ({
      step: `dep-${i}`,
      end: { kind: 'exited', code: 0 },
      outputs: [{ name: 'o', sha256: sha, bytes: 1 }],
    });
    const two = [(await lease(db, 'n0', { now: T0 }))!, (await lease(db, 'n1', { now: T0 }))!];
    await Promise.all(two.map((j) => report(db, j.id, 1, [made(Number(j.group.slice(2)))], { now: T0 })));
    const third = (await leaseJob(db, 'n', { now: T0 }))!;
    expect(third.job.group).toBe('b-2');
    expect(third.job.resources).toEqual(FOUR);
    await report(db, third.job.id, 1, [made(2)], { now: T0 });
    const last = (await lease(db, 'n', { now: T0 }))!;
    expect(await report(db, last.id, 1, [accepted('last')], { now: T0 })).toBe('done');
    expect((await getRun(run.id)).result).toMatchObject({ verdict: 'passed' });
    expect(await db.select().from(steps).where(eq(steps.runId, run.id))).toHaveLength(5);
    await expectBooksBalance();
  });

  it('ends when a fan-out’s list can’t be used', async () => {
    const fan = makeManifest(
      [
        step('list', 'a', ['job.submission'], { outputs: [{ name: 'items', maxBytes: 100, json: true }] }),
        step('dep', 'b', [], { ...out('o'), forEach: { list: 'list.items', max: 1 } }),
        step('last', 'c', ['dep.o'], { check: true }),
      ],
      { a: FOUR, b: FOUR, c: FOUR },
    );
    const { run } = await begin(fan);
    const list = (await lease(db, 'n', { now: T0 }))!;
    const outputs = [{ name: 'items', sha256: sha, bytes: 9, value: [{}, {}] }];
    await report(db, list.id, 1, [{ step: 'list', end: { kind: 'exited', code: 0 }, outputs }], { now: T0 });
    expect((await getRun(run.id)).result).toMatchObject({ verdict: 'couldnt_finish', reason: 'too_many_items' });
  });

  it('locks the other jobs of a run before the wallet', async () => {
    const { run } = await begin();
    await build(run.id);
    const held = [];
    for (const n of ['n0', 'n1', 'n2']) held.push((await lease(db, n, { now: at(2000) }))!);
    const [ends, beats] = held;
    const other = await getPool().connect();
    try {
      // A heartbeat, half way: it has its job, and wants the wallet next.
      await other.query('begin');
      await other.query('select id from verify.jobs where id = $1 for update', [beats.id]);
      const name: Record<string, string> = { b: 'left', c: 'right', d: 'last' };
      const told = report(db, ends.id, 1, [accepted(name[ends.group], 'reject')], { now: at(3000) });
      await vi.waitFor(async () => {
        // Not on that connection: a transaction sees this as it was at first.
        const { rows } = await getPool().query(
          `select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
        );
        expect(rows.length).toBeGreaterThan(0);
      }, 10_000);
      await other.query(`set local lock_timeout = '2s'`);
      await other.query('select account_id from verify.wallets where account_id = $1 for update', [run.accountId]);
      await other.query('commit');
      expect(await told).toBe('done');
    } finally {
      other.release();
    }
  });

  it('leases something else instead of waiting for a run that is busy', async () => {
    const { run } = await begin();
    await build(run.id);
    const first = (await lease(db, 'n0', { now: at(2000) }))!;
    const { run: other } = await begin();
    const holder = await getPool().connect();
    try {
      await holder.query('begin');
      await holder.query('select id from verify.jobs where id = $1 for update', [first.id]);
      const next = await lease(db, 'n1', { now: at(2000) });
      expect(next?.runId).toBe(other.id);
    } finally {
      await holder.query('rollback');
      holder.release();
    }
    expect((await lease(db, 'n2', { now: at(2000) }))?.runId).toBe(run.id);
  });

  // "leases something else instead of waiting for a run that is busy" has another run to lease; here the busy
  // run is the only one, and the lease must still answer at once (null) rather than wait.
  it('RP10-1: leases without waiting for a heartbeat on another job of the same run', async () => {
    const { run } = await begin();
    await build(run.id);
    const beats = (await lease(db, 'n0', { now: at(2000) }))!;
    const other = await getPool().connect();
    try {
      // A heartbeat, half way: it has its job, and waits for the wallet.
      await other.query('begin');
      await other.query('select id from verify.jobs where id = $1 for update', [beats.id]);
      const leasing = lease(db, 'n1', { now: at(2000) });
      // A lease takes milliseconds. Leasing the run's next job, or skipping the run, are both fine.
      const answer = await Promise.race([
        leasing.then(() => 'answered'),
        new Promise((resolve) => setTimeout(() => resolve('still waiting after 1 s'), 1000)),
      ]);
      await other.query('rollback');
      expect(answer).toBe('answered');
      // It passes over the busy run.
      expect(await leasing).toBeNull();
    } finally {
      other.release();
    }
  });

  it('never deadlocks when groups end, beat and expire at the same time', async () => {
    for (let round = 0; round < 5; round++) {
      const { run } = await begin();
      await build(run.id);
      const held = [];
      for (const n of ['n0', 'n1', 'n2']) held.push((await lease(db, n, { now: at(2000) }))!);
      const name: Record<string, string> = { b: 'left', c: 'right', d: 'last' };
      await Promise.all(
        held.flatMap((j, i) => [
          report(db, j.id, 1, [accepted(name[j.group], i === 1 ? 'reject' : 'accept')], { now: at(3000) }),
          heartbeat(db, j.id, 1, { now: at(3000) }),
          expire(db, { now: at(2000 + SLICE_MS - 1) }),
        ]),
      );
      expect((await getRun(run.id)).result).toMatchObject({ verdict: 'rejected' });
    }
    await expectBooksBalance();
  });
});

describe('nodes that have what a job needs (#23)', () => {
  const [A, B, T, U] = ['1', '2', '3', '4'].map((c) => c.repeat(64));
  const imageOf = (digest: string) => ({ image: `x/y@sha256:${digest}` });
  const oneStep = (digest: string) =>
    makeManifest([step('judge', 'g', ['job.submission'], { check: true, ...imageOf(digest) })], { g: FOUR });
  /** A job of one step on this image, queued at `now`. */
  async function addOn(digest: string, account: string = randomUUID(), now = T0) {
    const made = await start(db, account, randomUUID(), now, oneStep(digest));
    return (await db.select().from(jobs).where(eq(jobs.runId, made.id)))[0];
  }
  /** `make` (image A) makes a directory that `use` (image B) reads. */
  const TREE = makeManifest(
    [
      step('make', 'a', ['job.submission'], { outputs: [{ name: 't', maxBytes: 10, tree: true }], ...imageOf(A) }),
      step('use', 'b', ['make.t', 'job.submission'], { check: true, ...imageOf(B) }),
    ],
    { a: FOUR, b: FOUR },
  );
  /** Runs of TREE, one for each directory `make` made, in this order; returns their jobs of `use`. */
  async function madeTrees(...trees: string[]) {
    const made = [];
    for (const [i] of trees.entries()) made.push(await start(db, randomUUID(), randomUUID(), at(i), TREE));
    for (const [i, tree] of trees.entries()) {
      const first = (await lease(db, 'n', { now: at(i) }))!;
      expect(first.runId).toBe(made[i].id);
      const reports: StepReport[] = [
        { step: 'make', end: { kind: 'exited', code: 0 }, outputs: [{ name: 't', sha256: tree, bytes: 1 }] },
      ];
      expect(await report(db, first.id, 1, reports, { now: at(i) })).toBe('done');
    }
    const all = await db.select().from(jobs).where(eq(jobs.group, 'b'));
    return made.map((r) => all.find((j) => j.runId === r.id)!);
  }
  /** As if the node had asked for work at `when` with these. */
  const said = (id: string, images: string[], trees: string[], when: Date) =>
    db.update(nodes).set({ heldImages: images, heldTrees: trees, heldAt: when }).where(eq(nodes.id, id));
  /** Every node has ended a lease well, so what it says it has counts. */
  const trustAll = () => db.update(nodes).set({ endedWell: [true] });
  beforeEach(trustAll);
  const endsOf = async (id: string) => (await db.select().from(nodes).where(eq(nodes.id, id)))[0].endedWell;

  it('queues a job with the digests of its images and the hashes of the directories it reads', async () => {
    const [use] = await madeTrees(T);
    expect(use).toMatchObject({ images: [B], reads: [T] });
    const made = (await db.select().from(jobs).where(eq(jobs.runId, use.runId))).find((j) => j.group === 'a')!;
    expect(made).toMatchObject({ images: [A], reads: [] });
  });

  it('gives a node the job it has the image of, before older ones', async () => {
    const older = await addOn(A);
    const newer = await addOn(B, randomUUID(), at(1));
    expect((await lease(db, 'n0', { now: at(2), held: { images: [B] } }))?.id).toBe(newer.id);
    expect((await lease(db, 'n1', { now: at(2), held: { images: [B] } }))?.id).toBe(older.id);
  });

  it('gives a node the job whose directories it has, and counts each one', async () => {
    const [first, second] = await madeTrees(T, U);
    // Both are on image B; only the second reads U.
    const held = { images: [B], trees: [U] };
    expect((await lease(db, 'n0', { now: at(2), held }))?.id).toBe(second.id);
    expect((await lease(db, 'n1', { now: at(2), held }))?.id).toBe(first.id);
  });

  it('serves a node that says nothing in the order it always had', async () => {
    const made = [await addOn(A), await addOn(B, randomUUID(), at(1)), await addOn(A, randomUUID(), at(2))];
    const got = [];
    for (const n of ['n0', 'n1', 'n2']) got.push((await lease(db, n, { now: at(3) }))?.id);
    expect(got).toEqual(made.map((j) => j.id));
    expect((await db.select().from(nodes).where(eq(nodes.id, 'n0')))[0]).toMatchObject({
      heldImages: [],
      heldTrees: [],
    });
  });

  it('keeps the order between accounts: what a node has counts only among those with as many running', async () => {
    const [busy, idle] = [randomUUID(), randomUUID()];
    await addOn(A, busy);
    expect((await lease(db, 'n0', { now: T0 }))?.accountId).toBe(busy);
    const warm = await addOn(B, busy, at(1));
    const cold = await addOn(A, idle, at(2));
    // `busy` has a job running, so `idle` goes first, though the node has the image of `busy`'s.
    expect((await lease(db, 'n1', { now: at(3), held: { images: [B] } }))?.id).toBe(cold.id);
    expect((await lease(db, 'n2', { now: at(3), held: { images: [B] } }))?.id).toBe(warm.id);
  });

  it('lets a job wait a little for an idle node that has more of it', async () => {
    await said('n0', [A], [], T0);
    const j = await addOn(A, randomUUID(), T0);
    expect(await lease(db, 'n1', { now: at(2000) })).toBeNull();
    // As much is as good: no node waits for another just as warm.
    expect((await lease(db, 'n2', { now: at(2000), held: { images: [A] } }))?.id).toBe(j.id);
    const next = await addOn(A, randomUUID(), at(3000));
    expect((await lease(db, 'n0', { now: at(4000), held: { images: [A] } }))?.id).toBe(next.id);
  });

  it('waits only so long, then any node takes it, even while the warm node is there', async () => {
    const j = await addOn(A, randomUUID(), T0);
    await said('n0', [A], [], at(WARM_WAIT_MS - 1000));
    expect(await lease(db, 'n1', { now: at(WARM_WAIT_MS - 1) })).toBeNull();
    await said('n0', [A], [], at(WARM_WAIT_MS));
    expect((await lease(db, 'n1', { now: at(WARM_WAIT_MS) }))?.id).toBe(j.id);
  });

  it('doesn’t wait for a node that went away, is busy, can’t run it or is benched', async () => {
    const cases: [string, () => Promise<unknown>][] = [
      ['gone quiet', () => said('n0', [A], [], at(-HELD_FRESH_MS))],
      [
        'busy',
        async () => {
          await addOn(B, randomUUID(), at(-1));
          expect((await lease(db, 'n0', { now: T0, held: { images: [A, B] } }))?.images).toEqual([B]);
        },
      ],
      [
        'too small',
        async () => {
          await said('n0', [A], [], T0);
          await db.update(nodes).set({ cpus: 1 }).where(eq(nodes.id, 'n0'));
        },
      ],
      [
        'benched',
        async () => {
          await said('n0', [A], [], T0);
          await db.update(nodes).set({ failures: SICK_FAILURES, failedAt: T0 }).where(eq(nodes.id, 'n0'));
        },
      ],
      [
        'revoked',
        async () => {
          await said('n0', [A], [], T0);
          await db.update(nodes).set({ revokedAt: T0 }).where(eq(nodes.id, 'n0'));
        },
      ],
    ];
    for (const [why, make] of cases) {
      await resetDatabase();
      await addNodes();
      await trustAll();
      await make();
      const j = await addOn(A, randomUUID(), T0);
      expect((await lease(db, 'n1', { now: at(1000) }))?.id, why).toBe(j.id);
    }
  });

  it('lets a node that lies about what it has choose only for itself, and hold up others only briefly', async () => {
    const everything = { images: [A, B], trees: [T, U] };
    const [busy, idle] = [randomUUID(), randomUUID()];
    await addOn(A, busy);
    expect((await lease(db, 'n', { now: T0 }))?.accountId).toBe(busy);
    const later = await addOn(B, busy, at(1));
    const first = await addOn(A, idle, at(2));
    // Among accounts as before; its claim doesn't reach past them.
    expect((await lease(db, 'n0', { now: at(3), held: everything }))?.id).toBe(first.id);
    // While it is idle and says it has everything, others leave a new job to it, but only for a while.
    await db.update(jobs).set({ status: 'cancelled' }).where(eq(jobs.id, first.id));
    await said('n0', everything.images, everything.trees, at(WARM_WAIT_MS));
    expect(await lease(db, 'n1', { now: at(WARM_WAIT_MS) })).toBeNull();
    expect((await job(later.id)).status).toBe('queued');
    await said('n0', everything.images, everything.trees, at(WARM_WAIT_MS + 1));
    expect((await lease(db, 'n1', { now: at(WARM_WAIT_MS + 2) }))?.id).toBe(later.id);
  });

  it('looks at what a node has only among the first jobs in line (#23)', async () => {
    const account = randomUUID();
    const inLine = [];
    for (let i = 0; i < WARM_CANDIDATES; i++) inLine.push(await addOn(A, account, at(i)));
    const warm = await addOn(B, account, at(WARM_CANDIDATES));
    const later = at(WARM_CANDIDATES + WARM_WAIT_MS);
    // One past the first so many: as if it had nothing.
    expect((await lease(db, 'n0', { now: later, held: { images: [B] } }))?.id).toBe(inLine[0].id);
    // One of those went, so now it is among them.
    expect((await lease(db, 'n1', { now: later, held: { images: [B] } }))?.id).toBe(warm.id);
  });

  it('writes what a node says it has only when that changed (#23)', async () => {
    await db.execute(sql`create table if not exists public.held_writes (id text)`);
    await db.execute(sql`truncate public.held_writes`);
    await db.execute(sql`create or replace function public.count_held_write() returns trigger language plpgsql as $$
      begin insert into public.held_writes values (new.id); return new; end $$`);
    await db.execute(sql`create trigger count_held_writes before update of held_images, held_trees on verify.nodes
      for each row execute function public.count_held_write()`);
    try {
      const writes = async () => (await db.execute(sql`select count(*)::int as n from public.held_writes`)).rows[0].n;
      const held = { images: [A], trees: [T] };
      await lease(db, 'n0', { now: at(0), held });
      await lease(db, 'n0', { now: at(3000), held });
      expect(await writes()).toBe(1);
      // It still counts as asking just now.
      expect((await db.select().from(nodes).where(eq(nodes.id, 'n0')))[0].heldAt).toEqual(at(3000));
      await lease(db, 'n0', { now: at(6000), held: { images: [A, B], trees: [T] } });
      await lease(db, 'n0', { now: at(9000), held: { images: [A, B] } });
      expect(await writes()).toBe(3);
      expect((await db.select().from(nodes).where(eq(nodes.id, 'n0')))[0]).toMatchObject({
        heldImages: [A, B],
        heldTrees: [],
        heldAt: at(9000),
      });
    } finally {
      await db.execute(sql`drop trigger count_held_writes on verify.nodes`);
      await db.execute(sql`drop function public.count_held_write`);
      await db.execute(sql`drop table public.held_writes`);
    }
  });

  it('keeps how a node’s last leases ended: badly only when another node then did the job (#23)', async () => {
    await db.update(nodes).set({ endedWell: [] });
    const ran = await add(randomUUID());
    const l1 = (await lease(db, 'n0', { now: T0 }))!;
    expect(l1.id).toBe(ran.id);
    expect(await complete(db, l1.id, l1.leaseNo, null, { now: at(1) })).toBe(true);
    // It fails one, and another's lease of it runs out: nothing yet.
    await add(randomUUID(), randomUUID(), at(2));
    const l2 = (await lease(db, 'n0', { now: at(3) }))!;
    expect(await failed(db, l2.id, l2.leaseNo, { now: at(4) })).toBe(true);
    const l3 = (await lease(db, 'n1', { now: at(4 + RETRY_MS) }))!;
    expect(l3.id).toBe(l2.id);
    expect(await expire(db, { now: new Date(l3.paidUntil!.getTime() + 1) })).toBe(1);
    expect(await endsOf('n0')).toEqual([true]);
    expect(await endsOf('n1')).toEqual([]);
    // Then n2 does it: both ended badly.
    const later = new Date(l3.paidUntil!.getTime() + 1 + 2 * RETRY_MS);
    const l4 = (await lease(db, 'n2', { now: later }))!;
    expect(l4.id).toBe(l2.id);
    expect(await complete(db, l4.id, l4.leaseNo, null, { now: later })).toBe(true);
    expect([await endsOf('n0'), await endsOf('n1'), await endsOf('n2')]).toEqual([[true, false], [false], [true]]);
    // Only the last so many.
    await db
      .update(nodes)
      .set({ endedWell: Array.from({ length: ENDS_KEPT }, () => true) })
      .where(eq(nodes.id, 'n0'));
    await add(randomUUID(), randomUUID(), later);
    const l5 = (await lease(db, 'n0', { now: later }))!;
    expect(await failed(db, l5.id, l5.leaseNo, { now: later, cause: 'no_room' })).toBe(true);
    const then = new Date(later.getTime() + RETRY_MS);
    const l6 = (await lease(db, 'n3', { now: then }))!;
    expect(await complete(db, l6.id, l6.leaseNo, null, { now: then })).toBe(true);
    expect(await endsOf('n0')).toEqual([...Array.from({ length: ENDS_KEPT - 1 }, () => true), false]);
  });

  it('turns off what nodes have only for failures of jobs that then ended well elsewhere (#23 review: failures)', async () => {
    // A submission that makes every node fail: its run stalls, and no node is the worse for it.
    await add(randomUUID());
    let now = T0;
    for (let i = 0; i <= MAX_RETRIES; i++) {
      const l = (await lease(db, `n${i}`, { now }))!;
      expect(await failed(db, l.id, l.leaseNo, { now })).toBe(true);
      now = new Date(now.getTime() + RETRY_MS * 2 ** i);
    }
    expect((await run((await db.select().from(jobs))[0].id)).status).toBe('stalled');
    for (let i = 0; i <= MAX_RETRIES; i++) expect(await endsOf(`n${i}`)).toEqual([true]);
    // What they have still counts.
    const older = await addOn(A, randomUUID(), now);
    const newer = await addOn(B, randomUUID(), new Date(now.getTime() + 1));
    const got = await lease(db, 'n0', { now: new Date(now.getTime() + WARM_WAIT_MS + 2), held: { images: [B] } });
    expect(got?.id).toBe(newer.id);
    expect(older.status).toBe('queued');
  });

  it('keeps a node that says a copy was bad off that job, without counting it against the node (#23 review: bad_copy)', async () => {
    const current = 'c'.repeat(64);
    await db.insert(images).values({ digest: A, name: 'x/y', status: 'done', sha256: current, createdAt: T0 });
    const ends = Array.from({ length: 3 }, () => true);
    await db.update(nodes).set({ endedWell: ends });
    const j = await addOn(A, randomUUID(), T0);
    // Of a copy that isn't the one in use: out of date, or not true.
    await said('n0', [A], [], at(1));
    const l = (await lease(db, 'n0', { now: at(1), held: { images: [A] } }))!;
    expect(l.id).toBe(j.id);
    expect(await failed(db, l.id, l.leaseNo, { now: at(1), badCopy: { digest: A, sha256: 'b'.repeat(64) } })).toBe(
      true,
    );
    expect((await db.select().from(images).where(eq(images.digest, A)))[0]).toMatchObject({ sha256: current, bad: 0 });
    // Not again for a while, though it has the image; and nobody waits for it as warm.
    expect(await lease(db, 'n0', { now: at(2), held: { images: [A] } })).toBeNull();
    expect((await lease(db, 'n1', { now: at(2) }))?.id).toBe(j.id);
    // Not counted against it: not benched, and what it has still counts.
    expect(await failuresOf('n0')).toBe(0);
    expect(await endsOf('n0')).toEqual(ends);
    expect((await job(j.id)).failedOn).toEqual([]);
    // Of the copy in use, it may go on at once: that copy is made again.
    const k = await addOn(A, randomUUID(), at(3));
    const m = (await lease(db, 'n0', { now: at(3), held: { images: [A] } }))!;
    expect(m.id).toBe(k.id);
    expect(await failed(db, m.id, m.leaseNo, { now: at(3), badCopy: { digest: A, sha256: current } })).toBe(true);
    expect((await db.select().from(images).where(eq(images.digest, A)))[0]).toMatchObject({ sha256: null, bad: 1 });
    expect((await lease(db, 'n0', { now: at(3), held: { images: [A] } }))?.id).toBe(k.id);
    expect(await endsOf('n0')).toEqual(ends);
  });

  it('doesn’t deadlock two reports whose nodes failed each other’s jobs (#23 review: deadlock)', async () => {
    let deadlocks = 0;
    for (let round = 0; round < 40; round++) {
      await db.update(nodes).set({ failures: 0, failedAt: null });
      const now = at(round * 1000);
      const [a, b] = [await add(randomUUID(), randomUUID(), now), await add(randomUUID(), randomUUID(), now)];
      const la = (await lease(db, 'n0', { now }))!;
      const lb = (await lease(db, 'n1', { now }))!;
      expect(new Set([la.id, lb.id])).toEqual(new Set([a.id, b.id]));
      // Crossed: each failed on the other's node before.
      await db
        .update(jobs)
        .set({ failedOn: ['n1'] })
        .where(eq(jobs.id, la.id));
      await db
        .update(jobs)
        .set({ failedOn: ['n0'] })
        .where(eq(jobs.id, lb.id));
      const got = await Promise.allSettled([
        report(db, la.id, la.leaseNo, [accepted('judge')], { now }),
        report(db, lb.id, lb.leaseNo, [accepted('judge')], { now }),
      ]);
      for (const g of got) {
        if (g.status === 'rejected' && /deadlock/.test(String((g.reason as Error)?.cause ?? g.reason))) deadlocks++;
        else expect(g).toMatchObject({ status: 'fulfilled', value: 'done' });
      }
    }
    expect(deadlocks).toBe(0);
    // Postgres finds a deadlock after a second: on the code before, most rounds wait that long.
  }, 120_000);

  it('gives no first pick to a node that says it has everything and stalls (#23)', async () => {
    const everything = { images: [A, B], trees: [T, U] };
    await db.update(nodes).set({ endedWell: [] }).where(eq(nodes.id, 'n0'));
    // Before any lease of it ended, what it says doesn't count.
    await said('n0', everything.images, everything.trees, T0);
    const first = await addOn(A, randomUUID(), T0);
    expect((await lease(db, 'n1', { now: at(1000) }))?.id).toBe(first.id);
    expect(await complete(db, first.id, 1, null, { now: at(1500) })).toBe(true);
    // It ran one well, then stalls.
    await db
      .update(nodes)
      .set({ endedWell: [true] })
      .where(eq(nodes.id, 'n0'));
    const stalled = await addOn(A, randomUUID(), at(2000));
    expect((await lease(db, 'n0', { now: at(2000), held: everything }))?.id).toBe(stalled.id);
    expect(await expire(db, { now: at(2000 + SLICE_MS + 1) })).toBe(1);
    // Another node does it.
    const done = at(2000 + SLICE_MS + 1 + RETRY_MS);
    expect((await lease(db, 'n3', { now: done }))?.id).toBe(stalled.id);
    expect(await complete(db, stalled.id, 2, null, { now: done })).toBe(true);
    expect(await endsOf('n0')).toEqual([true, false]);
    // Idle and saying it has everything, it no longer makes the others wait.
    const base = 2000 + SLICE_MS + RETRY_MS;
    const now = at(base + 2);
    await said('n0', everything.images, everything.trees, now);
    const next = await addOn(B, randomUUID(), now);
    expect((await lease(db, 'n2', { now: at(base + 3) }))?.id).toBe(next.id);
    // Nor does it choose by what it says.
    const older = await addOn(A, randomUUID(), now);
    const newer = await addOn(B, randomUUID(), at(base + 4));
    expect((await lease(db, 'n0', { now: at(base + 5), held: { images: [B] } }))?.id).toBe(older.id);
    expect((await job(newer.id)).status).toBe('queued');
  });

  it('counts what a node says it has while most of its last leases ended well (#23)', async () => {
    const well = (n: number, bad: number) => [
      ...Array.from({ length: n }, () => true),
      ...Array.from({ length: bad }, () => false),
    ];
    for (const [ends, counts] of [
      [well(9, 1), true],
      [well(8, 2), false],
      [well(1, 0), true],
      [well(1, 1), false],
      [[], false],
    ] as const) {
      await resetDatabase();
      await addNodes();
      await db
        .update(nodes)
        .set({ endedWell: [...ends] })
        .where(eq(nodes.id, 'n0'));
      const older = await addOn(A, randomUUID(), T0);
      const newer = await addOn(B, randomUUID(), at(1));
      const got = await lease(db, 'n0', { now: at(WARM_WAIT_MS + 1), held: { images: [B] } });
      expect(got?.id, JSON.stringify(ends)).toBe(counts ? newer.id : older.id);
    }
  });

  it('prefers a node only while it holds fewer than so many jobs that need what it has (#23)', async () => {
    const held = { images: [B] };
    for (let i = 0; i < MAX_WARM_LEASED; i++) await addOn(B, randomUUID(), at(i));
    for (let i = 0; i < MAX_WARM_LEASED; i++) await lease(db, 'n0', { now: at(10), held });
    await addOn(B, randomUUID(), at(11));
    expect((await lease(db, 'n1', { now: at(12), held }))?.images).toEqual([B]);
    // n1 holds one such job, so it still gets the one it has over an older one.
    const older = await addOn(A, randomUUID(), at(13));
    const newer = await addOn(B, randomUUID(), at(14));
    const later = at(14 + WARM_WAIT_MS);
    expect((await lease(db, 'n1', { now: later, held }))?.id).toBe(newer.id);
    // n0 holds as many as it may: the oldest, as if it had nothing.
    await addOn(B, randomUUID(), at(15));
    expect((await lease(db, 'n0', { now: later, held }))?.id).toBe(older.id);
  });

  it('takes at most so many of what a node says, and only hashes', async () => {
    const images = [...Array.from({ length: 70 }, (_, i) => i.toString(16).padStart(64, '0')), 'x', A];
    const trees = Array.from({ length: 300 }, (_, i) => (i + 1000).toString(16).padStart(64, '0'));
    expect(await lease(db, 'n0', { now: T0, held: { images, trees } })).toBeNull();
    const [node] = await db.select().from(nodes).where(eq(nodes.id, 'n0'));
    expect(node.heldImages).toEqual(images.slice(0, 64));
    expect(node.heldTrees).toEqual(trees.slice(0, 256));
    // So A, past the cap, counts for nothing: the job goes to whoever asks.
    const j = await addOn(A, randomUUID(), at(1));
    expect((await lease(db, 'n1', { now: at(2) }))?.id).toBe(j.id);
  });
});

describe('database roles', () => {
  const as = async (role: string, statement: string) => {
    const client = await getPool().connect();
    try {
      await client.query('begin');
      await client.query(`set local role ${role}`);
      await client.query(statement);
      return 'allowed';
    } catch (err) {
      if ((err as { code?: string }).code === '42501') return 'denied';
      throw err;
    } finally {
      await client.query('rollback');
      client.release();
    }
  };

  beforeEach(async () => {
    for (const role of ['app', 'verify', 'dashboard']) {
      await db.execute(
        sql.raw(`do $$ begin create role ${role} nologin; exception when duplicate_object then null; end $$`),
      );
    }
    await applyGrants(getPool());
  });

  it.each([
    'update accounts set balance_micro = 0',
    "update markets set status = 'resolved'",
    'select 1 from markets',
    'select 1 from "user"',
    'select 1 from session',
    'insert into ledger_entries default values',
    'update submissions set reason = null',
    'delete from verify.jobs',
    'delete from verify.usage_entries',
    'update verify.usage_entries set free_micro = 0',
    'update verify.outbox set processed_at = now()',
  ])('verify may not: %s', async (statement) => expect(await as('verify', statement)).toBe('denied'));

  it.each([
    "update verify.jobs set status = 'done'",
    'update verify.outbox set kind = null',
    'update verify.usage_entries set free_micro = 0',
    'delete from verify.wallets',
    'select 1 from verify.archives',
    'select id from verify.nodes',
    'create table public.x (y int)',
  ])('app may not: %s', async (statement) => {
    // Postgres 14 and older let everyone create in `public`; ours is newer.
    expect(await as('app', statement)).toBe('denied');
  });

  it.each(['update verify.outbox set processed_at = now()', 'select 1 from markets', 'update markets set b = b'])(
    'app may: %s',
    async (statement) => expect(await as('app', statement)).toBe('allowed'),
  );

  it.each([
    'select token from session',
    'select ip_address from session',
    'select password from account',
    'select access_token from account',
    'select value from verification',
    'select key from apikey',
    'select code_hash from agent_codes',
    'select secret_hash from agent_links',
    'select token_sha256 from verify.nodes',
    'update markets set b = b',
    'insert into ledger_entries default values',
    'delete from comments',
    "update verify.jobs set status = 'done'",
    'create table public.x (y int)',
  ])('dashboard may not: %s', async (statement) => expect(await as('dashboard', statement)).toBe('denied'));

  it.each([
    'select 1 from markets',
    'select email from "user"',
    'select 1 from accounts',
    'select 1 from ledger_entries',
    'select 1 from events',
    'select user_id, updated_at from session',
    'select name, reference_id, last_request from apikey',
    'select id, last_seen_at from verify.nodes',
    'select 1 from verify.jobs',
    'select 1 from verify.outbox',
    'select created_at from drizzle.__drizzle_migrations',
  ])('dashboard may: %s', async (statement) => expect(await as('dashboard', statement)).toBe('allowed'));

  it('lets verify do its whole job', async () => {
    const account = randomUUID();
    await add(account);
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw('set local role verify'));
      const scopedDb = tx as unknown as typeof db;
      const j = await lease(scopedDb, 'n', { now: T0 });
      expect(await heartbeat(scopedDb, j!.id, 1, { now: at(60_000) })).not.toBeNull();
      await recordCloudSpend(tx, 5n, T0);
      expect(await complete(scopedDb, j!.id, 1, {}, { now: at(61_000) })).toBe(true);
    });
    expect(await events()).toEqual(['run.done']);
  });

  it('lets app queue a job', async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw('set local role app'));
      const r = await start(tx, randomUUID(), 's', T0);
      expect(r.status).toBe('running');
    });
  });
});
