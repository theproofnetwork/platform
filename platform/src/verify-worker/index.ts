import { WorkerEntrypoint } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@/db/schema';
import { expireFetches } from '@/server/compute/fetches';
import { cleanArchives } from '@/server/compute/archive';
import { expireImages } from '@/server/compute/images';
import { isolated } from '@/server/compute/isolated';
import { expire, settleFetches, settleHits } from '@/server/compute/queue';
import type { Db } from '@/server/ledger';
import { handle } from './app';
import { exportStored, placeExport, type PlacedExport, type StoredExport } from './exports';
import { ec2 } from './aws';
import { diskGbFor, MACHINE } from './machine';
import { presign, type StoreCredentials } from './presign';
import { readSources } from './sources';
import { storeSnapshot } from './snapshots';
import { bootScript, MAX_MACHINES, scale, wake, warnOfStuck, type ScalerOptions } from './scaler';

/** The verification Worker (issue #8). Its database role can't touch markets (`db/grants.ts`). */
interface Env {
  DB: { connectionString: string };
  LEASE_SECRET: string;
  R2_ENDPOINT: string;
  R2_BUCKET: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  /** Without these, no machine is ever started. */
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_REGION?: string;
  AWS_SUBNET_ID?: string;
  AWS_SECURITY_GROUP_ID?: string;
  AWS_IMAGE_ID?: string;
  ENVIRONMENT?: string;
  WORKER_URL?: string;
  /** "<key>@<sha256>" of the executor's archive in the bucket. */
  NODE_BUNDLE?: string;
  /** The web Worker's entry point for what ended (`src/worker.ts`). */
  WEB?: { arrived(): Promise<void> };
  /** For nodes, when Cloudflare Access is in front of this Worker. */
  ACCESS_CLIENT_ID?: string;
  ACCESS_CLIENT_SECRET?: string;
  /**
   * An Uptime Kuma push URL, called after every scheduled run that reached the
   * database: a heartbeat, so a Worker whose cron stopped or can't reach
   * Postgres raises an alarm (it can't raise one itself). Off when unset.
   */
  HEARTBEAT_URL?: string;
  /** Machines at once, unless `verify.pools` says otherwise (`npm run pool:max`, #255). */
  MAX_COMPUTE_NODES?: string;
  MAX_FETCH_NODES?: string;
}

/** A machine without work ends after this long. */
const IDLE_SECONDS = { fetch: 180, compute: 300 };

function machines(value: string | undefined, standard: number): number {
  const n = Number(value ?? standard);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, MAX_MACHINES) : standard;
}

/** The scaler's settings, or null where there are no machines to start. */
function scaler(env: Env, db: Db): ScalerOptions | null {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION, AWS_SUBNET_ID, AWS_SECURITY_GROUP_ID } = env;
  const { AWS_IMAGE_ID, ENVIRONMENT, WORKER_URL, NODE_BUNDLE } = env;
  if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY || !AWS_REGION || !AWS_SUBNET_ID || !AWS_SECURITY_GROUP_ID)
    return null;
  if (!AWS_IMAGE_ID || !ENVIRONMENT || !WORKER_URL || !NODE_BUNDLE) return null;
  const [key, bundleSha256] = NODE_BUNDLE.split('@');
  const provider = ec2({
    region: AWS_REGION,
    accessKeyId: AWS_ACCESS_KEY_ID,
    secretAccessKey: AWS_SECRET_ACCESS_KEY,
    subnetId: AWS_SUBNET_ID,
    securityGroupId: AWS_SECURITY_GROUP_ID,
    imageId: AWS_IMAGE_ID,
    environment: ENVIRONMENT,
    // Room for the largest job the pools advertise, beside the system and images.
    diskGb: diskGbFor(MACHINE.capacity.diskMb),
  });
  const userData = (pool: 'compute' | 'fetch', token: string) =>
    bootScript(
      {
        workerUrl: WORKER_URL,
        bundleUrl: presign(storeOf(env), 'GET', key, 3600),
        bundleSha256,
        idleSeconds: IDLE_SECONDS[pool],
        ...(env.ACCESS_CLIENT_ID && env.ACCESS_CLIENT_SECRET
          ? { access: { id: env.ACCESS_CLIENT_ID, secret: env.ACCESS_CLIENT_SECRET } }
          : {}),
      },
      pool,
      token,
    );
  return {
    db,
    provider,
    pools: [
      { pool: 'compute', max: machines(env.MAX_COMPUTE_NODES, 2), ...MACHINE },
      { pool: 'fetch', max: machines(env.MAX_FETCH_NODES, 1), ...MACHINE },
    ],
    userData,
    bundle: bundleSha256,
  };
}

async function scaleNodes(env: Env, db: Db): Promise<void> {
  const options = scaler(env, db);
  if (!options) {
    console.error(JSON.stringify({ level: 'error', msg: 'a setting is missing, so no machine is started' }));
    return;
  }
  const done = await scale(options);
  if (done.started.length + done.removed.length > 0)
    console.info(JSON.stringify({ level: 'info', msg: 'nodes', ...done }));
}

async function wakeNodes(env: Env, db: Db): Promise<void> {
  const options = scaler(env, db);
  const started = options ? await wake(options) : [];
  if (started.length > 0) console.info(JSON.stringify({ level: 'info', msg: 'woken', started }));
}

/** For the web Worker only: named entry points have no address. Something waits for a machine. */
export class Machines extends WorkerEntrypoint<Env> {
  async wake(): Promise<void> {
    await withDb(this.env, this.ctx, (db) => isolated('wake', () => wakeNodes(this.env, db)));
  }

  /**
   * Bytes `start` to `end` (exclusive) of a browsable copy (#148), for its pages; null when it isn't there. Only
   * this Worker may read the bucket, and only browsable copies (`snapshots/*.files.tar`) this way.
   */
  async readSources(sha256: string, start: number, end: number): Promise<Uint8Array | null> {
    return readSources(storeOf(this.env), sha256, start, end);
  }

  /**
   * Stores a snapshot the web app made itself (#137, a challenge from one Lean file): the bundle and its browsable
   * copy, each named by the sha256 of its bytes, which this Worker checks. Nothing else is written this way.
   */
  async storeSnapshot(
    bundle: { sha256: string; bytes: Uint8Array },
    sources: { sha256: string; bytes: Uint8Array },
  ): Promise<void> {
    await storeSnapshot(storeOf(this.env), bundle, sources);
  }

  /** Where a submitter puts an export (issue #33). The web app checks who may, and how much. */
  placeExport(accountId: string, sha256: string, bytes: number): PlacedExport {
    return placeExport(storeOf(this.env), accountId, sha256, bytes, new Date());
  }

  /** The uploaded export as the store has it, or null. */
  exportStored(accountId: string, sha256: string): Promise<StoredExport | null> {
    return exportStored(storeOf(this.env), accountId, sha256, new Date());
  }
}

function storeOf(env: Env): StoreCredentials {
  return {
    endpoint: env.R2_ENDPOINT,
    bucket: env.R2_BUCKET,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  };
}

interface Context {
  waitUntil(work: Promise<unknown>): void;
}

/** A pool per request: Workers forbids sharing connections between requests. */
async function withDb<T>(env: Env, ctx: Context, work: (db: Db) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: env.DB.connectionString, max: 2, statement_timeout: 15_000 });
  try {
    return await work(drizzle(pool, { schema }));
  } finally {
    ctx.waitUntil(pool.end());
  }
}

function heartbeat(env: Env, ctx: Context): void {
  if (!env.HEARTBEAT_URL) return;
  const beat = fetch(env.HEARTBEAT_URL, { signal: AbortSignal.timeout(10_000) }).then(
    (res) => {
      if (!res.ok) console.error(`heartbeat answered ${res.status}`);
    },
    (err) => console.error('heartbeat failed', err),
  );
  ctx.waitUntil(beat);
}

const worker = {
  async fetch(req: Request, env: Env, ctx: Context): Promise<Response> {
    // Tokens made with a guessable secret could be forged.
    if (!env.LEASE_SECRET || env.LEASE_SECRET.length < 32) return new Response('not configured', { status: 500 });
    return withDb(env, ctx, (db) =>
      handle(req, {
        db,
        secret: env.LEASE_SECRET,
        store: storeOf(env),
        bundle: env.NODE_BUNDLE?.split('@')[1],
        arrived: () => {
          // Best effort: the web Worker looks every minute anyway.
          if (env.WEB) ctx.waitUntil(env.WEB.arrived().catch((e) => console.error('the web app was not told', e)));
        },
        // On a connection of its own: this request's ends with it.
        queued: () => ctx.waitUntil(withDb(env, ctx, (own) => isolated('wake', () => wakeNodes(env, own)))),
        later: (work) => ctx.waitUntil(withDb(env, ctx, work)),
      }),
    );
  },

  /** Every minute: end leases that ran out, then see to the machines. */
  scheduled(_event: unknown, env: Env, ctx: Context): Promise<void> {
    return withDb(env, ctx, async (db) => {
      // Not isolated: with Postgres unreachable the steps below fail one by one
      // and are only logged; this throws instead, so no heartbeat goes out.
      await db.execute(sql`select 1`);
      await isolated('expire', () => expire(db));
      await isolated('expire fetches', () => expireFetches(db));
      await isolated('expire images', () => expireImages(db));
      await isolated('settle fetches', () => settleFetches(db));
      // Before machines are started for jobs that need none.
      await isolated('settle hits', () => settleHits(db));
      await isolated('scale', () => scaleNodes(env, db));
      await isolated('stuck', () => warnOfStuck(db, new Date()));
      const remove = async (object: string) => {
        if (!object.startsWith('cache/')) throw new Error('not an archive');
        const res = await fetch(presign(storeOf(env), 'DELETE', object, 300), { method: 'DELETE' });
        if (!res.ok && res.status !== 404) throw new Error(`deleting an archive answered ${res.status}`);
      };
      await isolated('clean archives', () => cleanArchives(db, remove));
    }).then(() => heartbeat(env, ctx));
  },
};

export default worker;
