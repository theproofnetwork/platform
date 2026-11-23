import { bindings, defineConfig, defineWorker } from 'cf/config';

// The dev Worker. Production gets its own at the cutover. Database and other
// bindings follow with the dev Hyperdrive config.
export default defineConfig({
  // Yannick's account (proofexchange.org); never whichever account the login defaults to.
  accountId: '2471e795cf2fe83986f684c4b94e6939',
  worker: defineWorker({
    name: 'proofexchange-web-dev',
    entrypoint: 'vinext/server/fetch-handler',
    compatibilityDate: '2026-11-23',
    assets: {
      htmlHandling: 'none',
      notFoundHandling: 'none',
      runWorkerFirst: ['/*', '!/_next/static/*', '!/*/_next/static/*'],
    },
    env: {
      ASSETS: bindings.assets(),
    },
  }),
});
