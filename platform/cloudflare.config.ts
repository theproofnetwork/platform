import { bindings, defineConfig, defineWorker, triggers } from 'cf/config';

// The web Worker of one environment, chosen by DEPLOY_ENV when building and deploying (deploy-dev.yml,
// deploy-prod.yml): `prod` is production, anything else staging. Both the build and the deploy must see
// the same value. Production runs on its workers.dev host until the cutover (PRODUCTION.md, step 12);
// until then qedmarket.com is a placeholder (wrangler.placeholder.jsonc).
const prod = process.env.DEPLOY_ENV === 'prod';

const env = prod
  ? {
      name: 'proofexchange-web-prod',
      domains: [] as string[],
      url: 'https://proofexchange-web-prod.proofmarket.workers.dev',
      // Who gets the admin scope (server/auth.ts). Real people: they register the verifier and get the alarms.
      admins: 'benedict.armstrong@inf.ethz.ch',
      // No Umami website of its own yet: analytics stay off.
      umamiWebsiteId: null,
      verify: 'proofexchange-verify-prod',
      // proofexchange-prod-app: the role `app` on pg-prod, through the tunnel pg-prod (infra/cloudflare/prod).
      hyperdrive: '36e1bbba0b4f476fad367f7b3d9ac826',
    }
  : {
      name: 'proofexchange-web-dev',
      domains: ['staging.qedmarket.com'],
      url: 'https://staging.qedmarket.com',
      // Test accounts only.
      admins: 'admin@proofexchange.test',
      // Website "qedmarket" in the Umami team "proofexchange" (ben-docker-1, `~/ops`).
      umamiWebsiteId: 'f9334686-7b80-4881-ad60-a74ec7474d53',
      verify: 'proofexchange-verify-dev',
      // proofexchange-dev-app: the role `app` on pg-dev, through the tunnel pg-dev.
      hyperdrive: 'f757f61923a647b08388096266f36a8d',
    };

export default defineConfig({
  // The account proofmarket; never whichever account the login defaults to.
  accountId: 'a5919e89cd62948d92e662cacb7f7efa',
  worker: defineWorker({
    name: env.name,
    entrypoint: './src/worker.ts',
    observability: { enabled: true },
    // Deploying to a custom domain needs a token that may edit Workers routes and DNS of qedmarket.com.
    domains: env.domains,
    workersDev: prod,
    // One host per environment: no per-version preview hosts.
    previewUrls: false,
    compatibilityDate: '2026-11-23',
    assets: {
      htmlHandling: 'none',
      notFoundHandling: 'none',
      // Browsers ask for /favicon.ico on every page: served as a file, it costs no Worker CPU (issue #48).
      runWorkerFirst: ['/*', '!/_next/static/*', '!/*/_next/static/*', '!/favicon.ico'],
    },
    // Every minute: verdicts and due markets. Daily: unconfirmed sign-ups (`src/worker.ts`).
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
      // Sign-up codes, sign-in links and other mail (server/mail.ts), through Resend. qedmarket.com is
      // verified there; its DNS records are in infra/cloudflare/mail.
      RESEND_API_KEY: bindings.secret(),
      MAIL_FROM: bindings.text('qedmarket <accounts@qedmarket.com>'),
      // Page analytics and browser errors. Counts only on BETTER_AUTH_URL's host (`app/layout.tsx`).
      ...(env.umamiWebsiteId
        ? {
            UMAMI_URL: bindings.text('https://analytics.qedmarket.com'),
            UMAMI_WEBSITE_ID: bindings.text(env.umamiWebsiteId),
          }
        : {}),
      // The shared login in front of the site (server/site-gate.ts). No password: public.
      SITE_USER: bindings.text('qed'),
      SITE_PASSWORD: bindings.secret(),
      // Declared here, not in the dashboard: a value set only there makes the deploy abort, as it would be overwritten.
      ADMIN_EMAILS: bindings.text(env.admins),
      // Starts machines at once when something waits for one. Each Worker names the other, so a new pair is deployed twice.
      VERIFY: bindings.worker({ worker: env.verify, exportName: 'Machines' }),
      DB: bindings.hyperdrive({ id: env.hyperdrive }),
    },
  }),
});
