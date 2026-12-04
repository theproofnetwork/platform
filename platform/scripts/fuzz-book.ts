import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/**
 * `npm run fuzz:book -- --seed=<n> --runs=<n>` (#219): the money fuzz of the book market
 * (`tests/integration/fuzz/`, `platform/AGENTS.md` "The money fuzz") for as long as you like, on one seed.
 *
 *   --seed=<n>       the seed to run (a failed run printed it). Without one, the short CI run.
 *   --runs=<n>       how many random sequences from that seed (default 100).
 *   --commands=<n>   at most this many operations in a sequence (default 24).
 *   --path=<p>       the path fast-check printed for a failure, to run just that sequence again.
 *
 * It needs `TEST_DATABASE_URL` (or `DATABASE_URL`), as the integration tests do, and empties that database.
 */
const wanted = new Map<string, string>([
  ['seed', 'FUZZ_SEED'],
  ['runs', 'FUZZ_RUNS'],
  ['commands', 'FUZZ_COMMANDS'],
  ['path', 'FUZZ_PATH'],
]);

const env = { ...process.env };
for (const arg of process.argv.slice(2)) {
  const match = /^--([a-z]+)=(.+)$/.exec(arg);
  const name = match && wanted.get(match[1]);
  if (!match || !name) {
    console.error(
      `fuzz:book: unknown argument ${arg}. Known: ${[...wanted.keys()].map((k) => `--${k}=<value>`).join(' ')}`,
    );
    process.exit(2);
  }
  env[name] = match[2];
}
if (!(env.TEST_DATABASE_URL || env.DATABASE_URL)) {
  console.error('fuzz:book: set TEST_DATABASE_URL (it is emptied by every run).');
  process.exit(2);
}

const bin = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
const run = spawnSync(
  process.execPath,
  [bin, 'run', 'tests/integration/book-fuzz.test.ts', '--project', 'integration', '-t', 'F-219-fuzz-runs'],
  {
    stdio: 'inherit',
    env,
  },
);
process.exit(run.status ?? 1);
