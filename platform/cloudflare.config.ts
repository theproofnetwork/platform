import { bindings, defineConfig, defineWorker, triggers } from 'cf/config';

// The dev Worker. Production gets its own at the cutover.
export default defineConfig({
  // Yannick's account (proofexchange.org); never whichever account the login defaults to.
  accountId: '2471e795cf2fe83986f684c4b94e6939',
  worker: defineWorker({
    name: 'proofexchange-web-dev',
    entrypoint: './src/worker.ts',
    observability: { enabled: true },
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
      BETTER_AUTH_URL: bindings.text('https://proofexchange-web-dev.yannick-funke.workers.dev'),
      // Repositories are copied by fetch nodes.
      SNAPSHOT_STORE: bindings.text('queue'),
      BETTER_AUTH_SECRET: bindings.secret(),
      // Page analytics and browser errors: website "qedmarket" in the Umami team "proofexchange"
      // (ben-docker-1, `~/ops`). Counts only on BETTER_AUTH_URL's host (`app/layout.tsx`).
      UMAMI_URL: bindings.text('https://analytics.qedmarket.com'),
      UMAMI_WEBSITE_ID: bindings.text('f9334686-7b80-4881-ad60-a74ec7474d53'),
      // Starts machines at once when something waits for one. Each Worker names the other, so a new pair is deployed twice.
      VERIFY: bindings.worker({ worker: 'proofexchange-verify-dev', exportName: 'Machines' }),
      // proofexchange-dev-app: the role `app` on pg-dev, through the tunnel pg-dev.
      DB: bindings.hyperdrive({ id: '41c2b9acf55a4a2aaf0d746153a56e6d' }),
    },
  }),
});
