import { execFileSync } from 'node:child_process';
import pkg from '../../package.json';
import { releaseFrom, NO_RELEASE, type Release } from '@/lib/release';

/** When this process (on Workers: this isolate) first answered, since Workers has no clock while modules load: a deploy restarts it, so a client sees a new one even without a commit. */
let startedAt: Date | undefined;

/**
 * What is running, for `GET /healthz`: the package version, the git commit
 * and when the process started. The commit is `GIT_COMMIT`: on Workers stamped
 * into the code at build time (`vite.config.ts`), in the Docker image set by the
 * deploy (docker-compose.prod.yml); else, outside production, read from the
 * checkout (`next dev`); else null (as is `unknown`, a build without it).
 */
export function runningVersion(): { version: string; commit: string | null; startedAt: Date } {
  return { version: pkg.version, commit: commit(), startedAt: (startedAt ??= new Date()) };
}

/**
 * The release the header shows (`lib/release.ts`): `GIT_DESCRIBE`, stamped at build time like `GIT_COMMIT`
 * (`vite.config.ts`); outside production read from the checkout, so `next dev` shows its tag, if it has one.
 */
export function currentRelease(): Release {
  const stamped = process.env.GIT_DESCRIBE?.trim();
  if (stamped && stamped !== 'unknown') return releaseFrom(stamped);
  if (process.env.NODE_ENV === 'production') return NO_RELEASE;
  try {
    return releaseFrom(
      execFileSync('git', ['describe', '--tags', '--match', 'v[0-9]*', '--long', '--always', '--dirty'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch {
    return NO_RELEASE;
  }
}

function commit(): string | null {
  const stamped = process.env.GIT_COMMIT?.trim();
  if (stamped && stamped !== 'unknown') return stamped;
  if (process.env.NODE_ENV === 'production') return null;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}
