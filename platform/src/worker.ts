import { indexSearchDocuments, indexEmbeddings } from '@/server/search-index';
import { setSearchAI, type SearchAI } from '@/server/embeddings';
import { env, WorkerEntrypoint } from 'cloudflare:workers';
import handler from 'vinext/server/fetch-handler';
import { createDb, createPool } from '@/db';
import { isolated } from '@/server/compute/isolated';
import { invocation, type Lifetime } from '@/server/runtime';
import { setExportStore, type ExportStore } from '@/server/exports';
import { setWaker } from '@/server/compute/wake';
import { processOutbox } from '@/server/compute/outbox';
import { sendMarketMails } from '@/server/market-mails';
import { completeDueDeletions } from '@/server/deletion';
import { defaultFetchDeps, refreshInstitutionLogos } from '@/server/institution-logos';
import { pruneUnconfirmedUsers } from '@/server/onboarding';
import { warnOfHeld } from '@/server/operators';
import { settlePendingMarkets } from '@/server/pending-markets';
import { alarmLongPauses } from '@/server/market-admin';
import { durableQueue, type MarketQueueNamespace } from '@/server/market-queue';
import { setMarketQueue } from '@/server/market-runner';
import { setSourcesReader } from '@/server/sources';
import { finishSnapshots } from '@/server/submissions';
import { adminAddresses } from '@/server/admins';
import { OperatorAlarms } from '@/server/verification/alarms';
import { settleDue } from '@/server/verification/outcome';
import { contentSecurityPolicy, newNonce, withPolicyOnRequest, withSecurityHeaders } from '@/server/security-headers';
import { siteGate, withCookie } from '@/server/site-gate';
import { wwwRedirect } from '@/server/www-redirect';

/** The web app Worker: the pages and API, and what runs on a schedule. */
const DAILY = '17 3 * * *';

/** `db/index.ts` reads it, as in Node. Not while modules load: Workers forbids that. */
function connectDatabase(): void {
  const search = env as { AI?: SearchAI; SEARCH_EMBEDDINGS_ENABLED?: string };
  setSearchAI(search.SEARCH_EMBEDDINGS_ENABLED === 'true' ? (search.AI ?? null) : null);
  const { DB } = env as { DB?: { connectionString: string } };
  if (DB) process.env.DATABASE_URL = DB.connectionString;
  // The queue of the isolated market runner (#363): bound only where it was switched on (`MARKET_RUNNER`, cloudflare.config.ts).
  const { MARKET_QUEUE } = env as { MARKET_QUEUE?: MarketQueueNamespace };
  setMarketQueue(MARKET_QUEUE ? durableQueue(MARKET_QUEUE) : null);
  const { VERIFY } = env as {
    VERIFY?: {
      wake(): Promise<void>;
      readSources(sha256: string, start: number, end: number): Promise<Uint8Array | null>;
    } & ExportStore;
  };
  setWaker(VERIFY ? () => VERIFY.wake() : null);
  // Only the verification Worker may read the bucket: the browsable copies come through it (#148).
  setSourcesReader(VERIFY ? (sha256, start, end) => VERIFY.readSources(sha256, start, end) : null);
  // Only the verification Worker can sign for the store (issue #33).
  setExportStore(
    VERIFY
      ? {
          placeExport: (accountId, sha256, bytes) => VERIFY.placeExport(accountId, sha256, bytes),
          exportStored: (accountId, sha256) => VERIFY.exportStored(accountId, sha256),
        }
      : null,
  );
}

async function startWhatWasCopied(db: ReturnType<typeof createDb>): Promise<void> {
  const started = await isolated('snapshots', () => finishSnapshots(db, new Date(), operators(db)));
  // Here nothing may outlast the call, so it isn't left to the background.
  const { VERIFY } = env as { VERIFY?: { wake(): Promise<void> } };
  if (started && VERIFY) await isolated('wake', () => VERIFY.wake());
}

/** Alarms by mail to the admins (`accounts.is_admin`), read from the database when one is raised. */
function operators(db: ReturnType<typeof createDb>): OperatorAlarms {
  return new OperatorAlarms(() => adminAddresses(db), process.env.BETTER_AUTH_URL ?? '');
}

/** Every minute, and daily (`DAILY`). */
async function tick(event: { cron: string }): Promise<void> {
  connectDatabase();
  const pool = createPool();
  const db = createDb(pool);
  try {
    if (event.cron === DAILY) {
      // Accounts whose 7 days are over become tombstones (#360); one that fails waits for the next day. First, and
      // isolated, so that nothing after it can stop it.
      await isolated('deletions', () => completeDueDeletions({}, db));
      await pruneUnconfirmedUsers({}, db);
      // The icons of up to 20 institutions, from their own websites, into our own table (`institution_logos`). A Worker
      // has no way to look a host name up, so the name rules of `lib/ssrf.ts` are what applies here.
      await isolated('institution logos', () => refreshInstitutionLogos({ deps: defaultFetchDeps(), database: db }));
      return;
    }
    await isolated('outbox', () => processOutbox(db, operators(db)));
    await startWhatWasCopied(db);
    await isolated('due markets', () => settleDue(null, db, new Date(), operators(db)));
    await isolated('long pauses', () => alarmLongPauses(db, operators(db), new Date()));
    await isolated('pending markets', () => settlePendingMarkets(null, db));
    await isolated('held markets', () => warnOfHeld(db, operators(db)));
    await isolated('search documents', () => indexSearchDocuments(db));
    await isolated('search embeddings', () => indexEmbeddings(db));
    // What this run resolved, to who held or follows it (issue #94). Last, so markets resolved
    // together go in one mail.
    await isolated('market mail', () => sendMarketMails(db));
  } finally {
    await pool.end();
  }
}

type Fetch = (req: Request, env: unknown, ctx: unknown) => Promise<Response>;

const worker = {
  ...handler,
  async fetch(req: Request, bindings: unknown, ctx: unknown): Promise<Response> {
    const www = wwwRedirect(req);
    if (www) return www;
    const { SITE_PASSWORD, SITE_USER } = bindings as { SITE_PASSWORD?: string; SITE_USER?: string };
    const gate = await siteGate(req, SITE_PASSWORD, SITE_USER);
    if ('refuse' in gate) return gate.refuse;
    connectDatabase();
    // Vite's dev server injects inline scripts of its own; the policy is for builds (issue #40).
    if ((import.meta as { env?: { DEV?: boolean } }).env?.DEV) {
      return withCookie(await (handler.fetch as unknown as Fetch)(gate.pass, bindings, ctx), gate.setCookie);
    }
    const { UMAMI_URL, EXPORT_UPLOAD_URL } = bindings as { UMAMI_URL?: string; EXPORT_UPLOAD_URL?: string };
    const csp = contentSecurityPolicy(newNonce(), { analyticsUrl: UMAMI_URL, uploadUrl: EXPORT_UPLOAD_URL });
    const res = await (handler.fetch as unknown as Fetch)(withPolicyOnRequest(gate.pass, csp), bindings, ctx);
    return withSecurityHeaders(withCookie(res, gate.setCookie), csp);
  },
  // What it leaves running (a wake after `take()` queued a fetch, an event) lives on with it (#305).
  async scheduled(event: { cron: string }, _bindings: unknown, ctx: Lifetime): Promise<void> {
    return invocation(ctx, () => tick(event));
  },
};

/**
 * For the verification Worker only: named entry points have no address. What
 * ended is acted on at once, instead of with the next minute's cron.
 */
export class Verdicts extends WorkerEntrypoint {
  async arrived(): Promise<void> {
    // As for the cron, what it leaves running lives on with it (#305).
    return invocation(this.ctx, async () => {
      connectDatabase();
      const pool = createPool();
      try {
        const db = createDb(pool);
        await isolated('outbox', () => processOutbox(db, operators(db)));
        // A copy may have arrived, too.
        await startWhatWasCopied(db);
        // What the verdicts resolved, to who held or follows it (issue #94).
        await isolated('market mail', () => sendMarketMails(db));
      } finally {
        await pool.end();
      }
    });
  }
}

/** The Durable Object of the isolated market runner (#363): exported always, bound only where it is switched on. */
export { MarketQueue } from '@/server/market-queue-do';

export default worker;
