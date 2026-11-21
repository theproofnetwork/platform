/**
 * The submission store on Postgres (F-005). Works with any Drizzle Postgres
 * driver: node-postgres in production, PGlite in tests.
 */
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { verificationSubmissions as submissions } from './db/schema.ts';
import type { SubmissionRecord, SubmissionStatus, SubmissionStore } from './store.ts';

type Row = typeof submissions.$inferSelect;
type NewRow = typeof submissions.$inferInsert;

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
    await this.db.insert(submissions).values(toRow(record));
  }

  async get(id: string): Promise<SubmissionRecord | undefined> {
    const [row] = await this.db.select().from(submissions).where(eq(submissions.id, id)).limit(1);
    return row && fromRow(row);
  }

  async update(record: SubmissionRecord): Promise<void> {
    const { id, ...changes } = toRow(record);
    const updated = await this.db.update(submissions).set(changes).where(eq(submissions.id, id)).returning({ id: submissions.id });
    if (updated.length === 0) throw new Error(`unknown submission ${id}`);
  }

  async listByStatus(status: SubmissionStatus): Promise<SubmissionRecord[]> {
    const rows = await this.db
      .select()
      .from(submissions)
      .where(eq(submissions.status, status))
      // "C" collation, so ties sort by id the same way as in the in-memory store.
      .orderBy(asc(submissions.submittedAt), sql`${submissions.id} collate "C"`);
    return rows.map(fromRow);
  }

  async findReusable(key: string): Promise<SubmissionRecord | undefined> {
    const [row] = await this.db
      .select()
      .from(submissions)
      .where(
        and(
          eq(submissions.key, key),
          eq(submissions.status, 'done'),
          isNull(submissions.reusedFrom),
          inArray(sql`${submissions.result} ->> 'verdict'`, ['passed', 'rejected']),
        ),
      )
      .orderBy(asc(submissions.submittedAt))
      .limit(1);
    return row && fromRow(row);
  }
}

/** Optional fields become NULL, so an update also clears them (e.g. currentRun after a run ends). */
function toRow(record: SubmissionRecord): NewRow {
  return {
    id: record.id,
    key: record.key,
    job: record.job,
    submittedAt: record.submittedAt,
    status: record.status,
    attempts: record.attempts,
    infraFailures: record.infraFailures,
    currentRun: record.currentRun ?? null,
    firstRun: record.firstRun ?? null,
    result: record.result ?? null,
    reusedFrom: record.reusedFrom ?? null,
    stalledReason: record.stalledReason ?? null,
  };
}

function fromRow(row: Row): SubmissionRecord {
  const record: SubmissionRecord = {
    id: row.id,
    key: row.key,
    job: row.job,
    submittedAt: row.submittedAt,
    status: row.status,
    attempts: row.attempts,
    infraFailures: row.infraFailures,
  };
  if (row.currentRun) record.currentRun = row.currentRun;
  if (row.firstRun) record.firstRun = row.firstRun;
  if (row.result) record.result = row.result;
  if (row.reusedFrom) record.reusedFrom = row.reusedFrom;
  if (row.stalledReason) record.stalledReason = row.stalledReason;
  return record;
}
