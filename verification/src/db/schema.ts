/** Database tables of F-005: the submission queue and the monthly budget. */
import { sql } from 'drizzle-orm';
import { bigint, check, index, integer, jsonb, pgTable, text } from 'drizzle-orm/pg-core';
import type { Job } from '../job.ts';
import type { RunResult } from '../runner-client.ts';
import type { CurrentRun, FinalResult, SubmissionStatus } from '../store.ts';

export const verificationSubmissions = pgTable(
  'verification_submissions',
  {
    id: text('id').primaryKey(),
    /** sha256 of the job's canonical JSON: "the same locators" (F-005-AC2). */
    key: text('key').notNull(),
    job: jsonb('job').$type<Job>().notNull(),
    /** Milliseconds since the epoch; orders the queue. */
    submittedAt: bigint('submitted_at', { mode: 'number' }).notNull(),
    status: text('status').$type<SubmissionStatus>().notNull(),
    attempts: integer('attempts').notNull().default(0),
    infraFailures: integer('infra_failures').notNull().default(0),
    currentRun: jsonb('current_run').$type<CurrentRun>(),
    firstRun: jsonb('first_run').$type<RunResult>(),
    result: jsonb('result').$type<FinalResult>(),
    reusedFrom: text('reused_from'),
    stalledReason: text('stalled_reason'),
  },
  (t) => [
    index('verification_submissions_queue').on(t.status, t.submittedAt, t.id),
    index('verification_submissions_key').on(t.key),
    check('verification_submissions_status', sql`${t.status} in ('queued', 'running', 'done', 'stalled')`),
    check('verification_submissions_counts', sql`${t.attempts} >= 0 and ${t.infraFailures} >= 0`),
  ],
);

/** Reserved plus spent per budget month (F-005-AC3). One row per month, updated atomically. */
export const verificationBudget = pgTable(
  'verification_budget',
  {
    /** `YYYY-MM` in UTC. */
    month: text('month').primaryKey(),
    usedCents: bigint('used_cents', { mode: 'number' }).notNull().default(0),
  },
  (t) => [check('verification_budget_used_cents', sql`${t.usedCents} >= 0`)],
);
