/**
 * The submission store on Postgres (ai-notes/architecture.md: the queue is a
 * table in Postgres). Works with any Drizzle Postgres driver: node-postgres
 * in production, PGlite in tests.
 */
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { runnerSubmissions } from './db/schema.ts';
import type { SubmissionRecord, SubmissionStatus, SubmissionStore } from './store.ts';

type Row = typeof runnerSubmissions.$inferSelect;
type NewRow = typeof runnerSubmissions.$inferInsert;

/** Generic over the Drizzle driver (node-postgres, PGlite, …) and its schema. */
export class PostgresSubmissionStore<
  THKT extends PgQueryResultHKT = PgQueryResultHKT,
  TSchema extends Record<string, unknown> = Record<string, never>,
> implements SubmissionStore {
  private readonly db: PgDatabase<THKT, TSchema>;

  constructor(db: PgDatabase<THKT, TSchema>) {
    this.db = db;
  }

  async add(record: SubmissionRecord): Promise<void> {
    await this.db.insert(runnerSubmissions).values(toRow(record));
  }

  async get(id: string): Promise<SubmissionRecord | undefined> {
    const [row] = await this.db.select().from(runnerSubmissions).where(eq(runnerSubmissions.id, id)).limit(1);
    return row && fromRow(row);
  }

  async update(record: SubmissionRecord): Promise<void> {
    const { id, ...changes } = toRow(record);
    const updated = await this.db
      .update(runnerSubmissions)
      .set(changes)
      .where(eq(runnerSubmissions.id, id))
      .returning({ id: runnerSubmissions.id });
    if (updated.length === 0) throw new Error(`unknown submission ${id}`);
  }

  async queued(): Promise<SubmissionRecord[]> {
    return this.listByStatus('queued');
  }

  async listByStatus(status: SubmissionStatus): Promise<SubmissionRecord[]> {
    const rows = await this.db
      .select()
      .from(runnerSubmissions)
      .where(eq(runnerSubmissions.status, status))
      // "C" collation, so ties sort by id the same way as in the in-memory store.
      .orderBy(asc(runnerSubmissions.submittedAt), sql`${runnerSubmissions.id} collate "C"`);
    return rows.map(fromRow);
  }

  async findReusable(key: string): Promise<SubmissionRecord | undefined> {
    const [row] = await this.db
      .select()
      .from(runnerSubmissions)
      .where(
        and(
          eq(runnerSubmissions.key, key),
          eq(runnerSubmissions.status, 'done'),
          isNull(runnerSubmissions.reusedFrom),
          inArray(sql`${runnerSubmissions.result} ->> 'verdict'`, ['passed', 'rejected']),
        ),
      )
      .orderBy(asc(runnerSubmissions.submittedAt))
      .limit(1);
    return row && fromRow(row);
  }
}

/** Optional fields become NULL, so an update also clears them (e.g. firstRun after a decision). */
function toRow(record: SubmissionRecord): NewRow {
  return {
    id: record.id,
    key: record.key,
    job: record.job,
    submittedAt: record.submittedAt,
    status: record.status,
    firstRun: record.firstRun ?? null,
    infraFailures: record.infraFailures,
    result: record.result ?? null,
    tamperedLocator: record.tamperedLocator ?? null,
    reusedFrom: record.reusedFrom ?? null,
  };
}

function fromRow(row: Row): SubmissionRecord {
  const record: SubmissionRecord = {
    id: row.id,
    key: row.key,
    job: row.job,
    submittedAt: row.submittedAt,
    status: row.status,
    infraFailures: row.infraFailures,
  };
  if (row.firstRun) record.firstRun = row.firstRun;
  if (row.result) record.result = row.result;
  if (row.tamperedLocator) record.tamperedLocator = row.tamperedLocator;
  if (row.reusedFrom) record.reusedFrom = row.reusedFrom;
  return record;
}
