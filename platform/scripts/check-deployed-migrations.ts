import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { JournalEntry } from './check-migrations';

/**
 * Refuses a deploy to a database that hasn't run this checkout's migrations
 * (issue #241): `npx tsx scripts/check-deployed-migrations.ts <site>`, in the
 * deploy workflows before anything is uploaded.
 *
 * Migrations are a step of their own (invariant 8), and the runner can't reach
 * the database, but the Worker that is running can: its `/healthz` says the
 * newest migration the database has (`migration`, the journal's `when`). It is
 * the comparison `db:migrate` makes, so it fails exactly when `db:migrate`
 * would still have something to run. Without the check, staging went down for
 * every signed-in user on 2026-11-30: `0028_pro_layout` was deployed but never
 * run.
 */

export type Verdict = { ok: true; note?: string } | { ok: false; reason: string };

/** Whether a deploy of `entries` may go to the database behind a `/healthz` that answered `body`. */
export function migrationVerdict(entries: JournalEntry[], body: unknown): Verdict {
  const latest = entries.at(-1);
  if (!latest) return { ok: true };
  if (typeof body !== 'object' || body === null || !('migration' in body)) {
    // A Worker from before this check: says nothing, so the first deploy with it isn't refused.
    return { ok: true, note: 'the running Worker does not report its migration yet; not checked this time' };
  }
  const migration = (body as { migration: unknown }).migration;
  if (typeof migration !== 'number') {
    return {
      ok: false,
      reason:
        'the running Worker cannot read which migrations ran. Run `npm run db:migrate` against the database (it also grants the `app` role that read), then deploy again.',
    };
  }
  const pending = entries.filter((e) => e.when > migration).map((e) => e.tag);
  if (pending.length === 0) return { ok: true };
  return {
    ok: false,
    reason: `the database has not run ${pending.length === 1 ? 'migration' : 'migrations'} ${pending.join(', ')}. Run \`npm run db:migrate\` against it first (dev: \`scripts/dev-db.sh npm run db:migrate\`; prod: PRODUCTION.md, step 6), then deploy again.`,
  };
}

async function main() {
  const site = process.argv[2];
  if (!site) throw new Error('usage: check-deployed-migrations.ts <site URL>');
  const journal = fileURLToPath(new URL('../drizzle/meta/_journal.json', import.meta.url));
  const { entries } = JSON.parse(readFileSync(journal, 'utf8')) as { entries: JournalEntry[] };

  const url = new URL('/healthz', site);
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}: ${await res.text()}`);
  const verdict = migrationVerdict(entries, await res.json());
  if (!verdict.ok) {
    console.error(`::error::Not deploying: ${verdict.reason}`);
    process.exit(1);
  }
  console.log(verdict.note ? `::warning::${verdict.note}` : `${url}: the database has every migration up to ${entries.at(-1)?.tag}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
