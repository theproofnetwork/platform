import { execFileSync } from 'node:child_process';
import pkg from '../../package.json';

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
