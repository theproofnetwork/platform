import { env, WorkerEntrypoint } from 'cloudflare:workers';
import handler from 'vinext/server/fetch-handler';
import { createDb, createPool } from '@/db';
import { isolated } from '@/server/compute/isolated';
import { setWaker } from '@/server/compute/wake';
import { processOutbox } from '@/server/compute/outbox';
import { pruneUnconfirmedUsers } from '@/server/onboarding';
import { finishSnapshots } from '@/server/submissions';
import { OperatorAlarms } from '@/server/verification/alarms';
import { settleDue } from '@/server/verification/outcome';
import { siteGate, withCookie } from '@/server/site-gate';

/** The web app Worker: the pages and API, and what runs on a schedule. */
const DAILY = '17 3 * * *';

/** `db/index.ts` reads it, as in Node. Not while modules load: Workers forbids that. */
function connectDatabase(): void {
  const { DB } = env as { DB?: { connectionString: string } };
  if (DB) process.env.DATABASE_URL = DB.connectionString;
  const { VERIFY } = env as { VERIFY?: { wake(): Promise<void> } };
  setWaker(VERIFY ? () => VERIFY.wake() : null);
}

async function startWhatWasCopied(db: ReturnType<typeof createDb>): Promise<void> {
  const started = await isolated('snapshots', () => finishSnapshots(db, new Date(), operators()));
  // Here nothing may outlast the call, so it isn't left to the background.
  const { VERIFY } = env as { VERIFY?: { wake(): Promise<void> } };
  if (started && VERIFY) await isolated('wake', () => VERIFY.wake());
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
  async fetch(req: Request, bindings: unknown, ctx: unknown): Promise<Response> {
    const url = new URL(req.url);
    if (url.hostname === 'www.qedmarket.com') {
      url.hostname = 'qedmarket.com';
      return Response.redirect(url.toString(), 301);
    }
    const gate = await siteGate(req, (bindings as { SITE_PASSWORD?: string }).SITE_PASSWORD);
    if ('refuse' in gate) return gate.refuse;
    connectDatabase();
    const res = await (handler.fetch as unknown as Fetch)(gate.pass, bindings, ctx);
    return withCookie(res, gate.setCookie);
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
      await startWhatWasCopied(db);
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
      const db = createDb(pool);
      await isolated('outbox', () => processOutbox(db, operators()));
      // A copy may have arrived, too.
      await startWhatWasCopied(db);
    } finally {
      await pool.end();
    }
  }
}

export default worker;
