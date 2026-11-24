import { env, WorkerEntrypoint } from 'cloudflare:workers';
import handler from 'vinext/server/fetch-handler';
import { createDb, createPool } from '@/db';
import { isolated } from '@/server/compute/isolated';
import { processOutbox } from '@/server/compute/outbox';
import { pruneUnconfirmedUsers } from '@/server/onboarding';
import { finishSnapshots } from '@/server/submissions';
import { OperatorAlarms } from '@/server/verification/alarms';
import { settleDue } from '@/server/verification/outcome';

/** The web app Worker: the pages and API, and what runs on a schedule. */
const DAILY = '17 3 * * *';

/** `db/index.ts` reads it, as in Node. Not while modules load: Workers forbids that. */
function connectDatabase(): void {
  const { DB } = env as { DB?: { connectionString: string } };
  if (DB) process.env.DATABASE_URL = DB.connectionString;
}

function operators(): OperatorAlarms {
  const admins = (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return new OperatorAlarms(admins, process.env.BETTER_AUTH_URL ?? '');
}

type Fetch = (req: Request, env: unknown, ctx: unknown) => Promise<Response>;

const worker = {
  ...handler,
  fetch(req: Request, bindings: unknown, ctx: unknown): Promise<Response> {
    connectDatabase();
    return (handler.fetch as unknown as Fetch)(req, bindings, ctx);
  },
  async scheduled(event: { cron: string }): Promise<void> {
    connectDatabase();
    const pool = createPool();
    const db = createDb(pool);
    try {
      if (event.cron === DAILY) {
        await pruneUnconfirmedUsers({}, db);
        return;
      }
      await isolated('outbox', () => processOutbox(db, operators()));
      await isolated('snapshots', () => finishSnapshots(db, new Date(), operators()));
      await isolated('due markets', () => settleDue(null, db));
    } finally {
      await pool.end();
    }
  },
};

/**
 * For the verification Worker only: named entry points have no address. What
 * ended is acted on at once, instead of with the next minute's cron.
 */
export class Verdicts extends WorkerEntrypoint {
  async arrived(): Promise<void> {
    connectDatabase();
    const pool = createPool();
    try {
      await processOutbox(createDb(pool), operators());
    } finally {
      await pool.end();
    }
  }
}

export default worker;
