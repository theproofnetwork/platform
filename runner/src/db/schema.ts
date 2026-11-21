/**
 * Database tables: the runner's queue (ai-notes/architecture.md: the queue is
 * a table in Postgres) and its monthly budget.
 */
import { sql } from 'drizzle-orm';
import { bigint, check, index, integer, jsonb, pgTable, text } from 'drizzle-orm/pg-core';
import type { Job } from '../contract.ts';
import type { LocatorName } from '../locators.ts';
import type { RunResult } from '../run-once.ts';
import type { FinalResult, SubmissionStatus } from '../store.ts';

export const runnerSubmissions = pgTable(
  'runner_submissions',
  {
    id: text('id').primaryKey(),
    /** sha256 of the job's canonical JSON: "the same locators" (F-003-AC8). */
    key: text('key').notNull(),
    job: jsonb('job').$type<Job>().notNull(),
    /** Milliseconds since the epoch; orders the queue. */
    submittedAt: bigint('submitted_at', { mode: 'number' }).notNull(),
    status: text('status').$type<SubmissionStatus>().notNull(),
    firstRun: jsonb('first_run').$type<RunResult>(),
    infraFailures: integer('infra_failures').notNull().default(0),
    result: jsonb('result').$type<FinalResult>(),
    tamperedLocator: text('tampered_locator').$type<LocatorName>(),
    reusedFrom: text('reused_from'),
  },
  (t) => [
    index('runner_submissions_queue').on(t.status, t.submittedAt, t.id),
    index('runner_submissions_key').on(t.key),
    check('runner_submissions_status', sql`${t.status} in ('queued', 'running', 'done', 'tampered', 'stalled')`),
    check('runner_submissions_infra_failures', sql`${t.infraFailures} >= 0`),
  ],
);

/** Reserved plus spent per budget month (F-003-AC10). One row per month, updated atomically. */
export const runnerBudget = pgTable(
  'runner_budget',
  {
    /** `YYYY-MM` in UTC. */
    month: text('month').primaryKey(),
    usedCents: bigint('used_cents', { mode: 'number' }).notNull().default(0),
  },
  (t) => [check('runner_budget_used_cents', sql`${t.usedCents} >= 0`)],
);
