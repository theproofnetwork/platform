import 'dotenv/config';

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
const { fakeSnapshotter, setSnapshotter } = await import('@/server/snapshots');
setSnapshotter(fakeSnapshotter());
