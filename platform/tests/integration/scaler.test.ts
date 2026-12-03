/** The autoscaler against a real Postgres and a cloud that lives in memory. */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloudSpend, fetches, jobs, nodes, outbox, pools as poolLimits } from '@/db/verify-schema';
import { Manifest } from '@/lib/contract';
import { askForFetch } from '@/server/compute/fetches';
import { processOutbox } from '@/server/compute/outbox';
import { startRun } from '@/server/compute/queue';
import { MemoryAlarms } from '@/server/verification/alarms';
import { ec2, sign, type Machine, type Provider } from '@/verify-worker/aws';
import { bootScript, MAX_MACHINES, scale, wake, warnOfStuck, type PoolConfig } from '@/verify-worker/scaler';
import { closePool, db, resetDatabase } from './helpers';

const T0 = new Date(Date.UTC(2026, 10, 24, 12));
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const capacity = { cpus: 2, memoryMb: 7000, diskMb: 20_000 };
const pools: PoolConfig[] = [
  { pool: 'compute', type: 'm', capacity, pricePerHourMicro: 60_000n, max: 2 },
  { pool: 'fetch', type: 'm', capacity, pricePerHourMicro: 60_000n, max: 1 },
];

class Cloud implements Provider {
  machines = new Map<string, Machine>();
  scripts: string[] = [];
  fail = false;
  loseAnswer = false;
  /**
   * The call never finishes, as when Workers cancels the invocation that made it (#305): `before` the cloud
   * got it, so no machine is made, or `after`, so one is.
   */
  hang: 'before' | 'after' | null = null;
  list = async () => [...this.machines.values()];
  start = async (_type: string, nodeId: string, userData: string) => {
    if (this.fail) throw new Error('no capacity');
    if (this.hang === 'before') return new Promise<string>(() => {});
    const instanceId = `i-${this.machines.size}-${randomUUID()}`;
    this.machines.set(instanceId, { instanceId, nodeId });
    this.scripts.push(userData);
    if (this.hang === 'after') return new Promise<string>(() => {});
    if (this.loseAnswer) throw new Error('connection lost');
    return instanceId;
  };
  terminate = async (id: string) => {
    this.machines.delete(id);
  };
}

let cloud: Cloud;
beforeEach(async () => {
  await resetDatabase();
  cloud = new Cloud();
  vi.restoreAllMocks();
});
afterAll(closePool);

const tick = (minutes: number, more: object = {}) =>
  scale({
    db,
    provider: cloud,
    pools,
    userData: (pool, token) => `${pool} ${token}`,
    now: at(minutes),
    ...more,
  });
const small = { cpus: 1, memoryMb: 1000, diskMb: 10 };
async function addWork(resources = small) {
  const manifest = Manifest.parse({
    version: 1,
    name: 'm',
    groups: { g: { min: small, default: resources } },
    entrypoints: {
      verify: {
        inputs: ['submission'],
        steps: [
          {
            name: 's',
            group: 'g',
            image: `x/y@sha256:${'a'.repeat(64)}`,
            command: ['x'],
            limits: { pids: 1 },
            check: true,
          },
        ],
      },
    },
  });
  const payload = { manifest, params: {}, inputs: {}, resources: {} };
  await startRun(db, { accountId: randomUUID(), subject: randomUUID(), entrypoint: 'verify', payload }, T0);
}
const seen = (minutes: number) => db.update(nodes).set({ lastSeenAt: at(minutes) });

describe('scaling', () => {
  it('starts nothing without work', async () => {
    expect(await tick(0)).toEqual({ started: [], removed: [] });
  });

  it('starts one machine per waiting job up to the maximum, and no more on the next tick', async () => {
    for (let i = 0; i < 5; i++) await addWork();
    expect((await tick(0)).started).toHaveLength(2);
    expect((await tick(1)).started).toHaveLength(0);
    expect(cloud.scripts[0]).toMatch(/^compute pxn_/);
    const rows = await db.select().from(nodes);
    expect(rows.map((n) => n.pool)).toEqual(['compute', 'compute']);
    expect(rows.every((n) => n.instanceId && n.expiresAt > at(60))).toBe(true);
  });

  it('takes the limit from verify.pools on every tick, without a deploy (#255)', async () => {
    for (let i = 0; i < 8; i++) await addWork();
    await db.insert(poolLimits).values({ pool: 'compute', maxNodes: 3 });
    expect((await tick(0)).started).toHaveLength(3);
    // Raised: more start on the next tick.
    await db.update(poolLimits).set({ maxNodes: 5 });
    expect((await tick(1)).started).toHaveLength(2);
    // Lowered: none start, and none of the running ones is stopped.
    await db.update(poolLimits).set({ maxNodes: 1 });
    const lowered = await tick(2);
    expect(lowered.started).toHaveLength(0);
    expect(lowered.removed).toHaveLength(0);
    expect(cloud.machines.size).toBe(5);
    // Without a row, the Worker's setting again.
    await db.delete(poolLimits);
    expect((await tick(3)).started).toHaveLength(0);
  });

  it('never starts more than the ceiling, whatever verify.pools says', async () => {
    for (let i = 0; i < MAX_MACHINES + 5; i++) await addWork();
    await db.insert(poolLimits).values({ pool: 'compute', maxNodes: MAX_MACHINES + 100 });
    expect((await tick(0)).started).toHaveLength(MAX_MACHINES);
  });

  it('starts machines at once when it is woken, and the same ones only once', async () => {
    await addWork();
    const options = {
      db,
      provider: cloud,
      pools,
      userData: (pool: string, token: string) => `${pool} ${token}`,
      now: at(0),
    };
    const woken = await Promise.all([wake(options), wake(options), wake(options)]);
    expect(woken.flat()).toHaveLength(1);
    expect((await tick(1)).started).toHaveLength(0);
  });

  it('starts fetch machines for fetches only', async () => {
    await askForFetch(db, { repoUrl: 'https://github.com/a/b', commit: 'a'.repeat(40) }, '', null, T0);
    expect((await tick(0)).started).toHaveLength(1);
    expect((await db.select().from(nodes))[0].pool).toBe('fetch');
    await db.update(fetches).set({ status: 'done' });
    expect((await tick(1)).started).toHaveLength(0);
  });

  it('F-298-AC1: counts jobs that share an archive once, and not at all while one of them is leased', async () => {
    for (let i = 0; i < 3; i++) await addWork();
    await db.update(jobs).set({ archiveKey: 'deps-8' });
    // Three jobs, one archive: one node can take one of them now, the others wait for it.
    expect((await tick(0)).started).toHaveLength(1);
    const [node] = await db.select().from(nodes);
    const [first] = await db.select().from(jobs).limit(1);
    await db
      .update(jobs)
      .set({ status: 'leased', nodeId: node.id, paidUntil: at(60) })
      .where(eq(jobs.id, first.id));
    await seen(1);
    // The other two wait behind the leased one: no spare node for them, however many ticks.
    expect((await tick(1)).started).toHaveLength(0);
    expect((await tick(2)).started).toHaveLength(0);
    expect(await db.select().from(nodes)).toHaveLength(1);
  });

  it('F-298-AC2: jobs on different archives, or on none, each count', async () => {
    await addWork();
    await addWork();
    const [one] = await db.select().from(jobs).limit(1);
    await db.update(jobs).set({ archiveKey: 'deps-8' }).where(eq(jobs.id, one.id));
    // One on an archive, one on none: two nodes, as before #298.
    expect((await tick(0)).started).toHaveLength(2);
  });

  it('starts nothing for work no machine can do', async () => {
    await addWork({ cpus: 64, memoryMb: 1000, diskMb: 10 });
    expect((await tick(0)).started).toEqual([]);
  });

  it('starts one machine when many ticks come at once', async () => {
    await addWork();
    const all = await Promise.all([0, 0, 0, 0].map((t) => tick(t)));
    expect(all.flatMap((s) => s.started)).toHaveLength(1);
  });

  it('starts nothing once the month’s money is spent', async () => {
    await addWork();
    await db.insert(cloudSpend).values({ month: '2026-11', spentMicro: 100n });
    expect((await tick(0, { platformCapMicro: 100n })).started).toEqual([]);
  });
});

describe('work that waits', () => {
  const told = async () => (await db.select().from(outbox)).filter((o) => o.kind === 'queue.stuck').length;

  it('is told to operators when no machine asks for it, and not too often', async () => {
    await addWork();
    await warnOfStuck(db, at(14));
    expect(await told()).toBe(0);
    await warnOfStuck(db, at(16));
    await warnOfStuck(db, at(17));
    expect(await told()).toBe(1);
    await warnOfStuck(db, at(16 + 6 * 60 + 1));
    expect(await told()).toBe(2);
  });

  it('is nothing to tell while machines work, however long it waits', async () => {
    await addWork();
    await tick(0);
    await seen(50);
    await warnOfStuck(db, at(60));
    expect(await told()).toBe(0);
  });
});

describe('the money of a month', () => {
  it('has a part for fetching, and the rest goes on without it', async () => {
    await db.insert(cloudSpend).values({ month: '2026-11', spentMicro: 15_000_000n, fetchMicro: 15_000_000n });
    await askForFetch(db, { repoUrl: 'https://github.com/x/y', commit: 'c'.repeat(40) }, '', null, at(0));
    expect((await tick(0)).started).toEqual([]);
    await addWork();
    expect((await tick(1)).started).toHaveLength(1);
  });

  it('is watched: operators are told once when half is spent', async () => {
    const told = async () => (await db.select().from(outbox)).filter((o) => o.kind === 'spend.half').length;
    await db.insert(cloudSpend).values({ month: '2026-11', spentMicro: 39_999_999n });
    await tick(0);
    expect(await told()).toBe(0);
    await db.update(cloudSpend).set({ spentMicro: 40_000_000n });
    await tick(1);
    await tick(2);
    expect(await told()).toBe(1);
    const alarms = new MemoryAlarms();
    await processOutbox(db, alarms);
    expect(alarms.raised.map((a) => a.kind)).toEqual(['half_of_cap_spent']);
  });
});

describe('what machines cost', () => {
  it('is booked every tick, for as long as they run, and no longer', async () => {
    await addWork();
    await tick(0);
    await seen(1);
    const spent = async () => (await db.select().from(cloudSpend))[0]?.spentMicro ?? 0n;
    await tick(30);
    expect(await spent()).toBe(30_000n);
    cloud.machines.clear();
    await tick(40);
    expect(await spent()).toBe(40_000n);
    const first = (await db.select().from(nodes).where(eq(nodes.startedAt, T0)))[0];
    expect(first.endedAt).toEqual(at(40));
  });
});

describe('machines that shouldn’t be there', () => {
  it('end when they never came up, and the next one waits', async () => {
    await addWork();
    await tick(0);
    expect((await tick(11)).removed).toHaveLength(1);
    expect((await db.select().from(nodes))[0].revokedAt).not.toBeNull();
    expect((await tick(12)).started).toEqual([]);
    expect((await tick(22)).started).toHaveLength(1);
  });

  it('are removed when nobody knows them', async () => {
    cloud.machines.set('i-x', { instanceId: 'i-x', nodeId: null });
    cloud.machines.set('i-y', { instanceId: 'i-y', nodeId: 'compute-unknown' });
    expect((await tick(0)).removed).toEqual(['i-x', 'i-y']);
    expect(cloud.machines.size).toBe(0);
  });

  it('are removed when they are too old, whatever they do', async () => {
    await addWork();
    await tick(0);
    await seen(1);
    await tick(12 * 60);
    expect(cloud.machines.size).toBeGreaterThan(0);
    await tick(12 * 60 + 1);
    const first = (await db.select().from(nodes).where(eq(nodes.startedAt, T0)))[0];
    expect(first.endedAt).not.toBeNull();
    expect(cloud.machines.has(first.instanceId!)).toBe(false);
  });

  it('are never a developer’s own nodes', async () => {
    await db.insert(nodes).values({ id: 'laptop', tokenSha256: 't', expiresAt: at(99), ...capacity });
    await tick(60);
    expect((await db.select().from(nodes))[0]).toMatchObject({ id: 'laptop', endedAt: null, revokedAt: null });
  });
});

describe('when the cloud fails', () => {
  it('waits before it tries again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await addWork();
    cloud.fail = true;
    expect((await tick(0)).started).toEqual([]);
    cloud.fail = false;
    expect((await tick(1)).started).toEqual([]);
    expect((await tick(11)).started).toHaveLength(1);
  });

  it('removes a machine whose answer was lost', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await addWork();
    cloud.loseAnswer = true;
    await tick(0);
    expect(cloud.machines.size).toBe(1);
    expect((await tick(1)).removed).toHaveLength(1);
  });

  it('never logs a token', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetcher = vi.fn(async () => new Response('<Code>Nope</Code>', { status: 400 }));
    const provider = ec2({ ...aws, environment: 'dev' }, fetcher as never);
    await addWork();
    await scale({ db, provider: { ...provider, list: async () => [] }, pools, userData: (_, t) => t, now: T0 });
    const said = JSON.stringify(log.mock.calls);
    expect(said).toContain('Nope');
    expect(said).not.toMatch(/pxn_|SECRET/);
  });
});

describe('a start that never finishes (#305)', () => {
  const fetchWaits = () => askForFetch(db, { repoUrl: 'https://github.com/a/b', commit: 'a'.repeat(40) }, '', null, T0);
  /** A wake whose call to start the machine is cancelled: it never returns, and nothing after it runs. */
  async function lostWake(minutes: number) {
    void wake({ db, provider: cloud, pools, userData: (pool, token) => `${pool} ${token}`, now: at(minutes) });
    await vi.waitFor(async () => expect(await db.select().from(nodes)).toHaveLength(1));
  }

  it('F-305-AC1 when it made no machine, the next node starts once the lost one is ended, without waiting 10 minutes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await fetchWaits();
    cloud.hang = 'before';
    await lostWake(0);
    cloud.hang = null;
    // Until it is ended, it counts as starting: nothing else starts for the same fetch.
    expect((await tick(1)).started).toEqual([]);
    const next = await tick(3);
    expect(next.started).toHaveLength(1);
    const rows = await db.select().from(nodes);
    expect(rows.map((n) => [n.instanceId !== null, n.endedAt?.getTime() ?? null])).toEqual(
      expect.arrayContaining([
        [false, at(3).getTime()],
        [true, null],
      ]),
    );
  });

  it('F-305-AC2 when it made a machine that never asks for work, the next one still waits', async () => {
    await fetchWaits();
    cloud.hang = 'after';
    await lostWake(0);
    cloud.hang = null;
    // Found by its node's name, so it is a machine, and is known by its instance from now on.
    expect((await tick(1)).removed).toEqual([]);
    expect((await db.select().from(nodes))[0].instanceId).not.toBeNull();
    expect((await tick(11)).removed).toHaveLength(1);
    expect((await tick(12)).started).toEqual([]);
    expect((await tick(20)).started).toEqual([]);
    expect((await tick(21)).started).toHaveLength(1);
  });

  it('F-305-AC2 a start the cloud refused still makes the next one wait', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await fetchWaits();
    cloud.fail = true;
    expect((await tick(0)).started).toEqual([]);
    cloud.fail = false;
    expect((await tick(3)).started).toEqual([]);
    expect((await tick(10)).started).toHaveLength(1);
  });

  it('F-305-AC3 is logged when its node is ended, with the node and its pool', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await fetchWaits();
    cloud.hang = 'before';
    await lostWake(0);
    cloud.hang = null;
    const [lost] = await db.select().from(nodes);
    await tick(1);
    expect(log).not.toHaveBeenCalled();
    await tick(3);
    const lines = log.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(lines).toContainEqual({
      level: 'error',
      msg: 'a node’s start never finished',
      nodeId: lost.id,
      pool: 'fetch',
    });
  });
});

const aws = {
  region: 'eu-north-1',
  accessKeyId: 'AK',
  secretAccessKey: 'SECRET',
  subnetId: 's',
  securityGroupId: 'g',
  imageId: 'ami',
  environment: 'dev',
  diskGb: 30,
};

describe('ec2', () => {
  it('sees only its environment, over pages', async () => {
    const pages = [
      '<instanceId>i-1</instanceId><tagSet><item><key>proofexchange-node</key><value>compute-1</value></item></tagSet><nextToken>n</nextToken>',
      '<instanceId>i-2</instanceId>',
    ];
    const bodies: string[] = [];
    const fetcher = async (_: string, init: { body: string }) => {
      bodies.push(init.body);
      return new Response(pages.shift());
    };
    expect(await ec2(aws, fetcher as never).list()).toEqual([
      { instanceId: 'i-1', nodeId: 'compute-1' },
      { instanceId: 'i-2', nodeId: null },
    ]);
    expect(bodies[0]).toContain('Filter.1.Value.1=dev');
    expect(bodies[1]).toContain('NextToken=n');
  });

  it('asks for a safe machine, once per node', async () => {
    let body = '';
    const fetcher = async (_: string, init: { body: string }) => {
      body = init.body;
      return new Response('<instanceId>i-1</instanceId>');
    };
    expect(await ec2(aws, fetcher as never).start('m', 'compute-1', 'x')).toBe('i-1');
    for (const part of ['ClientToken=compute-1', 'HttpTokens=required', 'HopLimit=1', 'ShutdownBehavior=terminate']) {
      expect(body).toContain(part);
    }
    expect(body).not.toContain('IamInstanceProfile');
  });

  it('signs the time and the body', () => {
    const one = sign(aws, 'h', 'a', T0).authorization;
    expect(one).toBe(sign(aws, 'h', 'a', T0).authorization);
    for (const other of [
      sign(aws, 'h', 'b', T0),
      sign(aws, 'h', 'a', at(1)),
      sign({ ...aws, region: 'x' }, 'h', 'a', T0),
    ]) {
      expect(other.authorization).not.toBe(one);
    }
  });
});

describe('the boot script', () => {
  const config = {
    workerUrl: 'https://verify.example.dev',
    bundleUrl: 'https://x.r2.example/b/k?X-Amz-Signature=ab%2F',
    bundleSha256: 'a'.repeat(64),
    idleSeconds: 600,
  };
  it('ends the machine whatever happens', () => {
    const script = bootScript(config, 'fetch', 'pxn_abc');
    expect(script).toContain("trap 'shutdown -h now' EXIT");
    expect(script.indexOf('shutdown -h +')).toBeLessThan(script.indexOf('curl'));
    expect(script).toContain('EXECUTOR_MODE=fetch');
  });
  it('passes Cloudflare Access when there is one', () => {
    expect(bootScript(config, 'fetch', 'pxn_abc')).not.toContain('ACCESS');
    const script = bootScript({ ...config, access: { id: 'a.access', secret: 'b_c-d' } }, 'fetch', 'pxn_abc');
    expect(script).toContain("EXECUTOR_ACCESS_ID='a.access' EXECUTOR_ACCESS_SECRET='b_c-d'\n/opt/px/bin");
  });
  it.each([
    ['the token', config, "a'; rm -rf /"],
    ['the address', { ...config, workerUrl: "https://x'$(id)" }, 'pxn_a'],
    ['the archive', { ...config, bundleUrl: "https://x/'; id" }, 'pxn_a'],
    ['the hash', { ...config, bundleSha256: 'x' }, 'pxn_a'],
    ['the access token', { ...config, access: { id: 'a', secret: "'; id" } }, 'pxn_a'],
  ])('takes no shell in %s', (_, c, token) =>
    expect(() => bootScript(c, 'compute', token)).toThrow('not a boot value'),
  );
});
