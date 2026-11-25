import { execFileSync } from 'node:child_process';
import { defineConfig } from 'vite';
import vinext from 'vinext';
import { cloudflare } from '@cloudflare/vite-plugin';

/**
 * The commit this build is made from, stamped into the code as
 * `process.env.GIT_COMMIT` (`server/version.ts`): a Worker has no checkout to
 * ask. GitHub Actions names it; a build by hand asks git. A checkout with
 * changes not committed gets `-dirty`, so `/healthz` never claims a commit it
 * isn't running.
 */
function gitCommit(): string {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    const git = (...args: string[]) =>
      execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return git('rev-parse', 'HEAD') + (git('status', '--porcelain') ? '-dirty' : '');
  } catch {
    return 'unknown';
  }
}

export default defineConfig({
  define: { 'process.env.GIT_COMMIT': JSON.stringify(gitCommit()) },
  plugins: [
    vinext(),
    cloudflare({
      viteEnvironment: {
        name: 'rsc',
        childEnvironments: ['ssr'],
      },
    }),
  ],
});
