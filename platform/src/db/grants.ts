import type { Pool } from 'pg';

/**
 * What the two runtime roles may do, applied after every migration. `app` is
 * the web app, `verify` the verification Worker; a database without them
 * (development, tests) is left alone.
 *
 * `verify` writes only its own schema, so it can't touch markets or play money.
 * `app` queues jobs, tops up and opens wallets and reads the outbox, but can't
 * change a job once it's queued or rewrite the usage ledger.
 */
const GRANTS: Record<'app' | 'verify', string[]> = {
  app: [
    'grant usage on schema public, verify to app',
    'grant select, insert, update, delete on all tables in schema public to app',
    'grant usage on all sequences in schema public, verify to app',
    'grant select on verify.wallets, verify.usage_entries, verify.fetches, verify.runs, verify.steps, verify.jobs, verify.outbox, verify.images, verify.cloud_spend, verify.fetch_usage to app',
    'grant insert on verify.images to app',
    'grant update (name, status, failures, error) on verify.images to app',
    'grant insert on verify.fetches, verify.runs, verify.steps, verify.jobs, verify.wallets, verify.usage_entries to app',
    'grant update (job_id) on verify.steps to app',
    'grant update on verify.wallets to app',
    'grant update (processed_at, tries) on verify.outbox to app',
    'grant update (status, result, failures, retries, created_at, account_id, for_run, wanted) on verify.fetches to app',
  ],
  verify: [
    'grant usage on schema verify to verify',
    'grant select, insert, update on verify.wallets, verify.fetches, verify.runs, verify.steps, verify.jobs, verify.nodes, verify.cloud_spend, verify.archives, verify.run_fetches, verify.images to verify',
    'grant select, insert, update, delete on verify.stale_objects to verify',
    'grant delete on verify.archives to verify',
    'grant select, insert, update, delete on verify.results to verify',
    'grant select, insert on verify.fetch_usage to verify',
    'grant select, insert on verify.usage_entries, verify.outbox to verify',
    'grant usage on all sequences in schema verify to verify',
  ],
};

export async function applyGrants(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ rolname: 'app' | 'verify' }>(
    `select rolname from pg_roles where rolname in ('app', 'verify')`,
  );
  for (const { rolname } of rows) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      // From a clean slate, so a right removed above is really gone.
      for (const schema of ['public', 'verify']) {
        await client.query(`revoke all on all tables in schema ${schema} from ${rolname}`);
        await client.query(`revoke all on all sequences in schema ${schema} from ${rolname}`);
      }
      for (const statement of GRANTS[rolname]) await client.query(statement);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
  }
}
