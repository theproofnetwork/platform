import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `npm run test:quick` (#364): the unit tests, and of the integration tests only the files that import something this
 * branch changed (`vitest --changed`, which follows the imports). A one-line change then does not wait for the whole
 * suite, which takes 12 minutes on a Windows machine. It is a first signal. `main` and the full CI run still run every
 * file, and so should you before you ask for a merge.
 *
 * `vitest --changed` follows imports. It cannot follow a test that reads a file (a migration, `config/`, the JSON
 * Schemas in `contract/`), so a change to such a file is named, and the integration files are then not enough.
 */

/** Where the code and its tests are, relative to the repository root. */
const FOLLOWED = /^platform\/(src|tests)\/.+\.(ts|tsx)$/;

/**
 * The changed files (paths from the repository root) that `vitest --changed` cannot connect to the tests that
 * depend on them: everything but the TypeScript under `platform/src` and `platform/tests`.
 */
export function unfollowed(changed: string[]): string[] {
  return changed.filter((file) => !FOLLOWED.test(file));
}

function git(args: string[]): string[] {
  const run = spawnSync('git', args, { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.trim()}`);
  return run.stdout.split('\n').filter(Boolean);
}

function vitest(args: string[]): number {
  const bin = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
  return spawnSync(process.execPath, [bin, 'run', ...args], { stdio: 'inherit' }).status ?? 1;
}

function main(): number {
  // The branch point, so that what `main` gained since is not counted as this branch's change.
  const mainRef = ['origin/main', 'main'].find(
    (ref) => spawnSync('git', ['rev-parse', '--verify', '-q', ref]).status === 0,
  );
  if (!mainRef) throw new Error('neither origin/main nor main exists here; run `git fetch origin`');
  const base = git(['merge-base', mainRef, 'HEAD'])[0];
  const changed = [
    ...new Set([
      ...git(['diff', '--name-only', base]),
      ...git(['ls-files', '--others', '--exclude-standard', '--full-name']),
    ]),
  ];
  // Both lists give paths from the repository root, whatever the directory.
  const root = git(['rev-parse', '--show-toplevel'])[0];
  process.chdir(join(root, 'platform'));

  console.log(`test:quick: ${changed.length} files changed since ${mainRef} (${base.slice(0, 8)}).`);
  console.log('test:quick: unit tests');
  let failed = vitest(['tests/unit', '--passWithNoTests']) !== 0;

  if (!(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL)) {
    console.log('test:quick: no TEST_DATABASE_URL, so the integration tests are not run.');
  } else {
    console.log('test:quick: integration tests that import a changed file');
    failed = vitest(['tests/integration', `--changed=${base}`, '--passWithNoTests']) !== 0 || failed;
  }

  const outside = unfollowed(changed);
  if (outside.length > 0) {
    const list = outside.slice(0, 5).join(', ') + (outside.length > 5 ? `, and ${outside.length - 5} more` : '');
    console.log(`test:quick: not followed into the tests: ${list}. Run \`npm run test:integration\` before a merge.`);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exit(main());
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
