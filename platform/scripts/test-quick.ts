import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `npm run test:quick` (#364): the unit tests, and of the integration tests only the files that this branch can have
 * changed the result of. A one-line change then does not wait for the whole suite, which takes 12 minutes on a Windows
 * machine. It is a first signal. `main` and CI run every file, and so should you before you ask for a merge.
 *
 * Which integration files: those that import something changed (`vitest --changed` follows the imports), and those
 * that name a changed file's path, because they read it as text (a guard on a source file, a migration).
 *
 * What it cannot see is named at the end: a change to a file that no test imports or names, such as the JSON Schemas in
 * `contract/` or `config/`, can still break a test that finds the file some other way.
 */

/** Changes `vitest --changed` follows into the tests: the code and the tests, but not the setup that every test loads. */
const FOLLOWED = /^platform\/(src|tests)\/.+\.(ts|tsx)$/;
const SETUP = 'platform/tests/setup-env.ts';

/**
 * The changed files (paths from the repository root) that `vitest --changed` cannot connect to the tests that
 * depend on them: everything but the TypeScript under `platform/src` and `platform/tests`, and the setup file.
 */
export function unfollowed(changed: string[]): string[] {
  return changed.filter((file) => file === SETUP || !FOLLOWED.test(file));
}

/** The paths, relative to `platform/`, that a test may spell out to read the file as text. */
export function readablePaths(changed: string[]): string[] {
  return changed
    .filter((file) => file.startsWith('platform/'))
    .map((file) => file.slice('platform/'.length))
    .filter((file) => /^(src|drizzle|config)\//.test(file));
}

function git(args: string[], okStatus = 0): string[] {
  const run = spawnSync('git', args, { encoding: 'utf8' });
  if (run.status !== okStatus && run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.trim()}`);
  return run.stdout.split('\n').filter(Boolean);
}

function vitest(args: string[]): number {
  const bin = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
  return spawnSync(process.execPath, [bin, 'run', ...args], { stdio: 'inherit' }).status ?? 1;
}

function main(): number {
  // The branch point, so that what `main` gained since is not counted as this branch's change. `npm run test:quick -- <ref>`
  // compares with another ref.
  const exists = (ref: string) => spawnSync('git', ['rev-parse', '--verify', '-q', ref]).status === 0;
  if (process.argv[2] && !exists(process.argv[2])) throw new Error(`${process.argv[2]} is not a ref here`);
  const mainRef = [process.argv[2], 'origin/main', 'main'].find((ref) => ref && exists(ref));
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
    // `git grep` answers 1 for no match.
    const readers = new Set(
      readablePaths(changed).flatMap((path) => git(['grep', '-l', '-F', '-e', path, '--', 'tests/integration'], 1)),
    );
    if (readers.size > 0) {
      console.log(`test:quick: integration tests that name a changed file: ${[...readers].join(', ')}`);
      failed = vitest([...readers]) !== 0 || failed;
    }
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
