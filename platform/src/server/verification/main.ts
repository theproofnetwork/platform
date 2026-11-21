import 'dotenv/config';
import { createDb, createPool } from '@/db';
import { OperatorAlarms } from './alarms';
import { Budget } from './budget';
import { HttpRunnerClient } from './runner-client';
import { Verification } from './service';
import { startWorker } from './worker';

/**
 * The verification worker (F-005), its own process: `npm run verification`.
 * In production the `verification` compose service, on the tools image.
 *
 *   RUNNER_URL                  the runner's API, e.g. http://runner:8080
 *   RUNNER_API_KEY              the platform's key for it
 *   VERIFICATION_BUDGET_CENTS   the monthly budget for runs
 *   VERIFICATION_INTERVAL_MS    between ticks (default 10 s)
 *   ADMIN_EMAILS                who gets alarms (also logged)
 */

/** Any fixed number; only this worker takes it. */
const LOCK_KEY = 5_005_005;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main() {
  const pool = createPool();
  // One worker at a time: the queue logic assumes it. A session lock, held on
  // one connection for the life of the process, released if it dies.
  const lock = await pool.connect();
  const { rows } = await lock.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [LOCK_KEY]);
  if (!rows[0]?.ok) throw new Error('another verification worker is running');

  const db = createDb(pool);
  const verification = new Verification({
    db,
    runner: new HttpRunnerClient({ baseUrl: required('RUNNER_URL'), apiKey: required('RUNNER_API_KEY') }),
    budget: new Budget(db, Number(required('VERIFICATION_BUDGET_CENTS'))),
    alarms: new OperatorAlarms(
      (process.env.ADMIN_EMAILS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      required('BETTER_AUTH_URL'),
    ),
  });
  const worker = startWorker(verification, { intervalMs: Number(process.env.VERIFICATION_INTERVAL_MS ?? 10_000) });
  await worker.started;
  console.info(JSON.stringify({ level: 'info', msg: 'verification worker started' }));

  const shutdown = async () => {
    await worker.stop();
    lock.release();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
