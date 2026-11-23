import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@/db/schema';
import { expireFetches } from '@/server/compute/fetches';
import { expire } from '@/server/compute/queue';
import type { Db } from '@/server/ledger';
import { handle } from './app';

/** The verification Worker (issue #8). Its database role can't touch markets (`db/grants.ts`). */
interface Env {
  DB: { connectionString: string };
  LEASE_SECRET: string;
  R2_ENDPOINT: string;
  R2_BUCKET: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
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

const worker = {
  fetch(req: Request, env: Env, ctx: Context): Promise<Response> {
    return withDb(env, ctx, (db) =>
      handle(req, {
        db,
        secret: env.LEASE_SECRET,
        store: {
          endpoint: env.R2_ENDPOINT,
          bucket: env.R2_BUCKET,
          accessKeyId: env.R2_ACCESS_KEY_ID,
          secretAccessKey: env.R2_SECRET_ACCESS_KEY,
        },
      }),
    );
  },

  /** Every minute: end leases that ran out. */
  scheduled(_event: unknown, env: Env, ctx: Context): Promise<void> {
    return withDb(env, ctx, async (db) => {
      await expire(db);
      await expireFetches(db);
    });
  },
};

export default worker;
