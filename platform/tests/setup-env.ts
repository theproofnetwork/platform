import 'dotenv/config';
import { vi } from 'vitest';

/**
 * Integration tests must never touch the dev database: they truncate every
 * table. Point the whole process at `TEST_DATABASE_URL` before anything
 * imports `@/db` and opens a pool.
 */
if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}

// Better Auth, for the auth tests. The origin matches the in-process test client.
process.env.BETTER_AUTH_URL = 'http://test.local';
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret-0000';
// Sign-up is limited to these domains in tests (example.org, ethz.ch).
process.env.INSTITUTION_DOMAINS_PATH = 'tests/fixtures/institution-domains.json';

// Made-up snapshots: nothing is fetched from GitHub in tests. Tests of snapshots
// themselves (tests/unit/snapshots.test.ts) and of a real runner set their own.
//
// The fake is set when a test file first imports the module, not here for every file (#364): loading it pulls in the
// S3 client, the database and the compute code, which took most of the time of a unit test that needs none of them
// (the setup of 150 files was 70% of the unit run in CI). A mock in a setup file applies to every test file, and
// `vi.mock` runs its factory only on the first import.
vi.mock('@/server/snapshots', async (importOriginal) => {
  const snapshots = await importOriginal<typeof import('@/server/snapshots')>();
  snapshots.setSnapshotter(snapshots.fakeSnapshotter());
  return { ...snapshots };
});
