import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Checks `drizzle/` before anything migrates (`npm run db:check`, in CI).
 *
 * Drizzle's migrator applies, in journal order, every migration whose `when`
 * is newer than the newest one a database has applied. So two branches that
 * each add a migration can merge into a journal where a later entry has an
 * older `when`: a database that already applied the newer one then skips it
 * silently, and its tables are never made (found in the review of #113).
 * This refuses that, and two migrations with one number:
 *
 * - every `.sql` file is `NNNN_name.sql`, and no two share `NNNN`;
 * - the journal's entries are numbered 0, 1, 2, … in order, each tag is its
 *   number and a file, and every file has an entry;
 * - each entry's `when` is greater than the one before.
 *
 * The fix for a failure is to regenerate the later branch's migration on top
 * of the other (`npm run db:generate`), never to edit `when` by hand.
 */

export interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

const FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;

/** What is wrong with a migrations folder: its `.sql` file names and its journal's entries. Empty when nothing is. */
export function migrationProblems(files: string[], entries: JournalEntry[]): string[] {
  const problems: string[] = [];
  const sql = files.filter((f) => f.endsWith('.sql')).sort();

  const byNumber = new Map<string, string[]>();
  for (const file of sql) {
    const m = FILE.exec(file);
    if (!m) {
      problems.push(`${file}: not named NNNN_name.sql`);
      continue;
    }
    byNumber.set(m[1], [...(byNumber.get(m[1]) ?? []), file]);
  }
  for (const [number, same] of byNumber) {
    if (same.length > 1) problems.push(`migration number ${number} is used by ${same.join(' and ')}`);
  }

  const tags = new Set<string>();
  entries.forEach((entry, i) => {
    tags.add(entry.tag);
    if (entry.idx !== i) problems.push(`journal entry ${i} (${entry.tag}) has idx ${entry.idx}`);
    if (!entry.tag.startsWith(`${String(i).padStart(4, '0')}_`)) {
      problems.push(`journal entry ${i} has tag ${entry.tag}, which does not start with its number`);
    }
    if (!sql.includes(`${entry.tag}.sql`)) problems.push(`journal entry ${entry.tag} has no file ${entry.tag}.sql`);
    const before = entries[i - 1];
    if (before && !(entry.when > before.when)) {
      problems.push(
        `journal entry ${entry.tag} has when ${entry.when}, not after ${before.tag}'s ${before.when}: ` +
          'a database that applied the earlier one would skip it; regenerate it with `npm run db:generate`',
      );
    }
  });
  for (const file of sql) {
    if (!tags.has(file.replace(/\.sql$/, ''))) problems.push(`${file} is not in the journal`);
  }
  return problems;
}

/** The problems of the folder `dir` (`drizzle/` by default). */
export function checkMigrationsDir(dir: string): string[] {
  const journal = JSON.parse(readFileSync(join(dir, 'meta', '_journal.json'), 'utf8')) as { entries: JournalEntry[] };
  return migrationProblems(readdirSync(dir), journal.entries);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'drizzle');
  const problems = checkMigrationsDir(dir);
  for (const p of problems) console.error(`migrations: ${p}`);
  if (problems.length > 0) process.exit(1);
  console.log('migrations: numbers unique, journal in order');
}
