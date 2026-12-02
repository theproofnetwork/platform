import type { Pool } from 'pg';

/** Of `verify.nodes`, what the web app and the dashboard read: all but `token_sha256`. */
const NODE_COLUMNS_APP_READS = [
  'id',
  'pool',
  'cpus',
  'memory_mb',
  'disk_mb',
  'expires_at',
  'revoked_at',
  'last_seen_at',
  'failures',
  'failed_at',
  'bundle',
  'instance_id',
  'started_at',
  'ended_at',
  'price_per_hour_micro',
  'accounted_until',
].join(', ');

/**
 * What the runtime roles may do, applied after every migration. `app` is
 * the web app, `verify` the verification Worker, `dashboard` the admin
 * dashboard (read-only); a database without them (development, tests) is
 * left alone.
 *
 * `verify` writes only its own schema, so it can't touch markets or play money; it reads whether an account is
 * the platform's, and nothing else of an account.
 * `app` queues jobs, tops up and opens wallets and reads the outbox, but can't
 * change a job once it's queued or rewrite the usage ledger. For the admin
 * board (issue #81) it also reads archives and nodes, but never a node's token
 * hash (`NODE_COLUMNS_APP_READS`), and it writes neither. It reads which
 * migrations ran, for `/healthz` and the deploy's check (issue #241).
 */
type Role = 'app' | 'verify' | 'dashboard';

/** Of `session`, what the dashboard reads to count active people: never the token, the address or the browser. */
const SESSION_COLUMNS_DASHBOARD_READS = 'id, user_id, created_at, updated_at, expires_at';

/** Of `apikey`, what the dashboard reads: never `key` (its hash) or `metadata`. */
const APIKEY_COLUMNS_DASHBOARD_READS = [
  'id',
  'config_id',
  'name',
  'start',
  'reference_id',
  'prefix',
  'enabled',
  'request_count',
  'last_request',
  'expires_at',
  'created_at',
  'updated_at',
  'permissions',
].join(', ');

const GRANTS: Record<Role, string[]> = {
  app: [
    'grant usage on schema public, verify to app',
    'grant select, insert, update, delete on all tables in schema public to app',
    'grant usage on all sequences in schema public, verify to app',
    'grant select on verify.wallets, verify.usage_entries, verify.fetches, verify.runs, verify.steps, verify.jobs, verify.outbox, verify.images, verify.cloud_spend, verify.fetch_usage, verify.archives to app',
    `grant select (${NODE_COLUMNS_APP_READS}) on verify.nodes to app`,
    'grant insert on verify.images to app',
    'grant update (name, status, failures, error) on verify.images to app',
    'grant insert on verify.fetches, verify.runs, verify.steps, verify.jobs, verify.wallets, verify.usage_entries to app',
    'grant update (job_id) on verify.steps to app',
    'grant update on verify.wallets to app',
    'grant update (processed_at, tries) on verify.outbox to app',
    'grant update (status, result, failures, retries, created_at, account_id, for_run, wanted) on verify.fetches to app',
    'grant usage on schema drizzle to app',
    'grant select (created_at) on drizzle.__drizzle_migrations to app',
  ],
  verify: [
    'grant usage on schema verify to verify',
    // Which accounts are the platform's, for its fetch limits (#252): nothing else of an account.
    'grant usage on schema public to verify',
    'grant select (id, is_platform) on public.accounts to verify',
    'grant select, insert, update on verify.wallets, verify.fetches, verify.runs, verify.steps, verify.jobs, verify.nodes, verify.cloud_spend, verify.archives, verify.run_fetches, verify.images to verify',
    'grant select, insert, update, delete on verify.stale_objects to verify',
    'grant delete on verify.archives to verify',
    'grant select, insert, update, delete on verify.results to verify',
    // Operators set the limits (`npm run pool:max`, #255); the scaler only reads them.
    'grant select on verify.pools to verify',
    'grant select, insert on verify.fetch_usage to verify',
    'grant select, insert on verify.usage_entries, verify.outbox to verify',
    'grant usage on all sequences in schema verify to verify',
  ],
  // The admin dashboard (dashboard.qedmarket.com, issue #293): reads everything but secrets, writes nothing. Its
  // actions go through the API with each admin's own token. The login is also read-only and has a statement
  // timeout (infra/postgres), so a slow query can't hold up the site.
  dashboard: [
    'grant usage on schema public, verify, drizzle to dashboard',
    'grant select on all tables in schema public, verify to dashboard',
    // Tokens, password hashes, OAuth tokens, sign-in codes and agents' secrets.
    'revoke select on public.session, public.account, public.verification, public.apikey, public.agent_codes, public.agent_links, verify.nodes from dashboard',
    `grant select (${SESSION_COLUMNS_DASHBOARD_READS}) on public.session to dashboard`,
    `grant select (${APIKEY_COLUMNS_DASHBOARD_READS}) on public.apikey to dashboard`,
    `grant select (${NODE_COLUMNS_APP_READS}) on verify.nodes to dashboard`,
    'grant select on drizzle.__drizzle_migrations to dashboard',
  ],
};

export async function applyGrants(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ rolname: Role }>(
    `select rolname from pg_roles where rolname in ('app', 'verify', 'dashboard')`,
  );
  for (const { rolname } of rows) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      // From a clean slate, so a right removed above is really gone.
      for (const schema of ['public', 'verify', 'drizzle']) {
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
