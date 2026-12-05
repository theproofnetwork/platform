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

/**
 * The newest tag `v…` before this commit and how far after it (`lib/release.ts`), stamped as
 * `process.env.GIT_DESCRIBE` for the version on the About page. Needs the tags: the deploy workflows check out the whole
 * history (`fetch-depth: 0`); with none, the short commit stands in, and with no git, `unknown`.
 */
function gitDescribe(): string {
  try {
    return execFileSync('git', ['describe', '--tags', '--match', 'v[0-9]*', '--long', '--always', '--dirty'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

export default defineConfig({
  define: {
    'process.env.GIT_COMMIT': JSON.stringify(gitCommit()),
    'process.env.GIT_DESCRIBE': JSON.stringify(gitDescribe()),
  },
  plugins: [
    vinext(),
    cloudflare({
      // AI has no local implementation. Keep preview/dev offline unless explicitly opted in;
      // otherwise merely declaring the disabled production binding requires Cloudflare login.
      remoteBindings: process.env.CLOUDFLARE_REMOTE_BINDINGS === 'true',
      viteEnvironment: {
        name: 'rsc',
        childEnvironments: ['ssr'],
      },
    }),
  ],
});
