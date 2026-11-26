import { bindings, defineConfig, defineWorker, triggers } from 'cf/config';

// The dev Worker. Production gets its own at the cutover.
export default defineConfig({
  // The account proofmarket; never whichever account the login defaults to.
  accountId: 'a5919e89cd62948d92e662cacb7f7efa',
  worker: defineWorker({
    name: 'proofexchange-web-dev',
    entrypoint: './src/worker.ts',
    observability: { enabled: true },
    // Deploying needs a token that may edit Workers routes and DNS of qedmarket.com.
    // www only redirects to the apex (src/worker.ts).
    domains: ['qedmarket.com', 'www.qedmarket.com'],
    compatibilityDate: '2026-11-23',
    assets: {
      htmlHandling: 'none',
      notFoundHandling: 'none',
      runWorkerFirst: ['/*', '!/_next/static/*', '!/*/_next/static/*'],
    },
    // Every minute: verdicts and due markets. Daily: unconfirmed sign-ups (`src/worker.ts`).
    triggers: [triggers.scheduled({ schedule: '* * * * *' }), triggers.scheduled({ schedule: '17 3 * * *' })],
    env: {
      ASSETS: bindings.assets(),
      BETTER_AUTH_URL: bindings.text('https://qedmarket.com'),
      // Repositories are copied by fetch nodes.
      SNAPSHOT_STORE: bindings.text('queue'),
      BETTER_AUTH_SECRET: bindings.secret(),
      // The shared password in front of the site (server/site-gate.ts). Unset: public.
      SITE_PASSWORD: bindings.secret(),
      // Starts machines at once when something waits for one. Each Worker names the other, so a new pair is deployed twice.
      VERIFY: bindings.worker({ worker: 'proofexchange-verify-dev', exportName: 'Machines' }),
      // proofexchange-dev-app: the role `app` on pg-dev, through the tunnel pg-dev.
      DB: bindings.hyperdrive({ id: 'f757f61923a647b08388096266f36a8d' }),
    },
  }),
});
