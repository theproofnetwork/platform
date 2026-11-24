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
      // Starts machines at once when something waits for one. Each Worker names the other, so a new pair is deployed twice.
      VERIFY: bindings.worker({ worker: 'proofexchange-verify-dev', exportName: 'Machines' }),
      // proofexchange-dev-app: the role `app` on pg-dev, through the tunnel pg-dev.
      DB: bindings.hyperdrive({ id: '41c2b9acf55a4a2aaf0d746153a56e6d' }),
    },
  }),
});
