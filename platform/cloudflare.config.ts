import { bindings, defineConfig, defineWorker, exports as workerExports, triggers } from 'cf/config';

// The web Worker of one environment, chosen by DEPLOY_ENV when building and deploying (deploy-dev.yml,
// deploy-prod.yml): `prod` is production, anything else staging. Both the build and the deploy must see
// the same value. Production is qedmarket.com; www.qedmarket.com redirects there (server/www-redirect.ts).
const prod = process.env.DEPLOY_ENV === 'prod';

const env = prod
  ? {
      name: 'proofexchange-web-prod',
      domains: ['qedmarket.com', 'www.qedmarket.com'],
      url: 'https://qedmarket.com',
      // Website "qedmarket" in the Umami team "proofexchange" (ben-docker-1, `~/ops`), staging's until #353.
      umamiWebsiteId: 'f9334686-7b80-4881-ad60-a74ec7474d53',
      verify: 'proofexchange-verify-prod',
      // proofexchange-prod-app: the role `app` on pg-prod, through the tunnel pg-prod (infra/cloudflare/prod).
      hyperdrive: '36e1bbba0b4f476fad367f7b3d9ac826',
      // The starting grant of a new account: 10,000 credits, in micro-units (issue #311).
      startingBalanceMicro: '10000000000',
      // Shadow mode of the ladder (#219, server/ladder-shadow.ts): off until the owner decides, then '1'.
      ladderShadow: null,
      // Near the database, as staging (below), where it cut page times by three to five (#280).
      placement: { mode: 'smart' } as const,
      // Public since 2026-12-02: no site password, and no secret for one (a declared secret must be set to deploy).
      siteGate: false,
    }
  : {
      name: 'proofexchange-web-dev',
      domains: ['staging.qedmarket.com'],
      url: 'https://staging.qedmarket.com',
      // No Umami website of its own: analytics stay off, so test traffic never mixes with production's (#353).
      umamiWebsiteId: null,
      verify: 'proofexchange-verify-dev',
      // proofexchange-dev-app: the role `app` on pg-dev, through the tunnel pg-dev.
      hyperdrive: 'f757f61923a647b08388096266f36a8d',
      // Unset: the default of `startingBalanceMicro()` (server/accounts.ts), 1,000 credits.
      startingBalanceMicro: null,
      // Shadow mode of the ladder (#219, server/ladder-shadow.ts): a record of what the ladder would have charged; no money moves.
      ladderShadow: '1',
      // Run near the database rather than at the visitor's edge: a page makes several round trips to Postgres,
      // each one across an ocean from a far edge. Cloudflare moves the Worker once it has seen enough traffic.
      placement: { mode: 'smart' } as const,
      // Behind the shared login (server/site-gate.ts) until it opens.
      siteGate: true,
    };

// The isolated market runner (#363, ARCHITECTURE.md, "One writer per market"): `inline` (also when unset, or a word
// that is none of the others) is off, and the deployment is as it was, with no Durable Object. `isolated` and `auto`
// add the Durable Object `MarketQueue` and its binding. Set by a repository variable of the deploy workflows, and, as
// `DEPLOY_ENV`, seen by the build and the deploy alike. Which markets use it is an admin setting, with no deploy.
const marketRunnerWord = process.env.MARKET_RUNNER?.trim().toLowerCase();
const marketRunner = marketRunnerWord === 'isolated' || marketRunnerWord === 'auto' ? marketRunnerWord : 'inline';

// The account proofmarket; never whichever account the login defaults to.
const ACCOUNT_ID = 'a5919e89cd62948d92e662cacb7f7efa';

export default defineConfig({
  accountId: ACCOUNT_ID,
  worker: defineWorker({
    name: env.name,
    entrypoint: './src/worker.ts',
    observability: { enabled: true },
    ...(marketRunner !== 'inline'
      ? { exports: { MarketQueue: workerExports.durableObject({ storage: 'sqlite' }) } }
      : {}),
    ...(env.placement ? { placement: env.placement } : {}),
    // Deploying to a custom domain needs a token that may edit Workers routes and DNS of qedmarket.com.
    domains: env.domains,
    // One host per environment: no workers.dev host, no per-version preview hosts.
    workersDev: false,
    previewUrls: false,
    compatibilityDate: '2026-11-23',
    assets: {
      htmlHandling: 'none',
      notFoundHandling: 'none',
      // Browsers ask for /favicon.ico on every page: served as a file, it costs no Worker CPU (issue #48).
      runWorkerFirst: ['/*', '!/_next/static/*', '!/*/_next/static/*', '!/favicon.ico'],
    },
    // Every minute: verdicts and due markets. Daily: unconfirmed sign-ups, accounts whose deletion is due and institutions' icons (`src/worker.ts`).
    triggers: [triggers.scheduled({ schedule: '* * * * *' }), triggers.scheduled({ schedule: '17 3 * * *' })],
    env: {
      ASSETS: bindings.assets(),
      AI: bindings.ai(),
      // No paid inference until explicitly enabled. Build the index before switching the default.
      SEARCH_EMBEDDINGS_ENABLED: bindings.text('false'),
      SEARCH_DEFAULT_MODE: bindings.text('keyword'),
      BETTER_AUTH_URL: bindings.text(env.url),
      // Repositories are copied by fetch nodes.
      SNAPSHOT_STORE: bindings.text('queue'),
      BETTER_AUTH_SECRET: bindings.secret(),
      // Keys the hashes of the addresses of deleted accounts (#360, server/deletion.ts). Never changed once set: the hashes
      // kept so far would no longer match. Without it deleting an account is refused.
      DELETED_EMAIL_SECRET: bindings.secret(),
      // Sign-up codes, sign-in links and other mail (server/mail.ts), through Resend. qedmarket.com is
      // verified there; its DNS records are in infra/cloudflare/mail.
      RESEND_API_KEY: bindings.secret(),
      MAIL_FROM: bindings.text('qedmarket <accounts@qedmarket.com>'),
      // The starting grant of a new account, in micro-units. Only prod sets it; staging keeps the default.
      ...(env.startingBalanceMicro ? { STARTING_BALANCE_MICRO: bindings.text(env.startingBalanceMicro) } : {}),
      // Shadow mode of the ladder (#219): `1` on, `0` off, unset off here in production (server/ladder-shadow.ts).
      ...(env.ladderShadow ? { LADDER_SHADOW: bindings.text(env.ladderShadow) } : {}),
      // Page analytics and browser errors. Counts only on BETTER_AUTH_URL's host (`app/layout.tsx`).
      ...(env.umamiWebsiteId
        ? {
            UMAMI_URL: bindings.text('https://analytics.qedmarket.com'),
            UMAMI_WEBSITE_ID: bindings.text(env.umamiWebsiteId),
          }
        : {}),
      // Optional: the `User-Agent` of the daily job that fetches institutions' icons (server/institution-logos.ts). Read from
      // the deploy's environment; unset, the job sends the plain token `qedmarket-logo-cache/1.0`. Never a personal detail.
      ...(process.env.LOGO_FETCH_USER_AGENT
        ? { LOGO_FETCH_USER_AGENT: bindings.text(process.env.LOGO_FETCH_USER_AGENT) }
        : {}),
      // Where browsers upload exports (issue #33): the store's endpoint, allowed in the page's connect-src.
      // The verification Worker signs for its R2_ENDPOINT (wrangler.verify*.jsonc), which must be this one (tests/unit/export-upload.test.ts).
      EXPORT_UPLOAD_URL: bindings.text(`https://${ACCOUNT_ID}.r2.cloudflarestorage.com`),
      // The shared login in front of the site (server/site-gate.ts). No password: public.
      ...(env.siteGate ? { SITE_USER: bindings.text('qed'), SITE_PASSWORD: bindings.secret() } : {}),
      // Starts machines at once when something waits for one. Each Worker names the other, so a new pair is deployed twice.
      VERIFY: bindings.worker({ worker: env.verify, exportName: 'Machines' }),
      DB: bindings.hyperdrive({ id: env.hyperdrive }),
      // The isolated market runner's mode (`server/market-runner.ts`). The queue, one Durable Object a market, exists only when on.
      MARKET_RUNNER: bindings.text(marketRunner),
      ...(marketRunner !== 'inline'
        ? { MARKET_QUEUE: bindings.durableObject({ worker: env.name, exportName: 'MarketQueue' }) }
        : {}),
    },
  }),
});
