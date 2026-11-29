import { bindings, defineConfig, defineWorker, triggers } from 'cf/config';

// The dev Worker, at staging.qedmarket.com. Production gets its own at the cutover; until then
// qedmarket.com is a placeholder (wrangler.placeholder.jsonc).
export default defineConfig({
  // The account proofmarket; never whichever account the login defaults to.
  accountId: 'a5919e89cd62948d92e662cacb7f7efa',
  worker: defineWorker({
    name: 'proofexchange-web-dev',
    entrypoint: './src/worker.ts',
    observability: { enabled: true },
    // Deploying needs a token that may edit Workers routes and DNS of qedmarket.com.
    domains: ['staging.qedmarket.com'],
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
      BETTER_AUTH_URL: bindings.text('https://staging.qedmarket.com'),
      // Repositories are copied by fetch nodes.
      SNAPSHOT_STORE: bindings.text('queue'),
      BETTER_AUTH_SECRET: bindings.secret(),
      // Sign-up codes, sign-in links and other mail (server/mail.ts), through Resend. qedmarket.com is
      // verified there; its DNS records were added by hand, outside OpenTofu.
      RESEND_API_KEY: bindings.secret(),
      MAIL_FROM: bindings.text('qedmarket <accounts@qedmarket.com>'),
      // Page analytics and browser errors: website "qedmarket" in the Umami team "proofexchange"
      // (ben-docker-1, `~/ops`). Counts only on BETTER_AUTH_URL's host (`app/layout.tsx`).
      UMAMI_URL: bindings.text('https://analytics.qedmarket.com'),
      UMAMI_WEBSITE_ID: bindings.text('f9334686-7b80-4881-ad60-a74ec7474d53'),
      // The shared login in front of the site (server/site-gate.ts). No password: public.
      SITE_USER: bindings.text('qed'),
      SITE_PASSWORD: bindings.secret(),
      // Who gets the admin scope on staging (server/auth.ts). Declared here, not in the dashboard:
      // a value set only there makes "Deploy dev" abort, as it would be overwritten. Test accounts only.
      ADMIN_EMAILS: bindings.text('admin@proofexchange.test'),
      // Starts machines at once when something waits for one. Each Worker names the other, so a new pair is deployed twice.
      VERIFY: bindings.worker({ worker: 'proofexchange-verify-dev', exportName: 'Machines' }),
      // proofexchange-dev-app: the role `app` on pg-dev, through the tunnel pg-dev.
      DB: bindings.hyperdrive({ id: 'f757f61923a647b08388096266f36a8d' }),
    },
  }),
});
