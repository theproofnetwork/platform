/**
 * Where submissions and their state live (F-005). In memory for tests;
 * store-postgres.ts for production.
 */
import type { Reservation } from './budget.ts';
import type { Job } from './job.ts';
import type { RunResult } from './runner-client.ts';

export interface FinalResult {
  verdict: 'passed' | 'rejected' | 'couldnt_finish';
  reason: string;
  message: string;
  evidenceUrl: string;
  decidedAt: string;
}

export type SubmissionStatus =
  /** Waiting to be sent to the runner: the first run, the confirming second run, or a retry. */
  | 'queued'
  /** Sent to the runner; the run is waiting, running, or not yet picked up after a restart. */
  | 'running'
  | 'done'
  /** Can't continue without operators (retries used up, the runner refused); they were alarmed. */
  | 'stalled';

/** The run currently at the runner. Stored before the request is sent, so a restart can send it again. */
export interface CurrentRun {
  /** 1-based: counts every run sent for this submission (first, second, retries). */
  attempt: number;
  /** One per submission and attempt (F-005, "Recovery"). */
  idempotencyKey: string;
  /** Set once the runner accepted the run. */
  runId?: string;
  /** The budget reserved for this run, settled when it ends. */
  reservation: Reservation;
}

export interface SubmissionRecord {
  id: string;
  job: Job;
  /** Identifies "the same locators" (F-005-AC2). */
  key: string;
  /** Orders the queue; compared with the market's due date for the outcome. */
  submittedAt: number;
  status: SubmissionStatus;
  /** Runs sent so far. */
  attempts: number;
  infraFailures: number;
  currentRun?: CurrentRun;
  /** The first run's result, once it passed and waits for its confirming second run. */
  firstRun?: RunResult;
  result?: FinalResult;
  /** Set when the verdict was reused from an earlier submission. */
  reusedFrom?: string;
  /** Why the submission stalled. */
  stalledReason?: string;
}

export interface SubmissionStore {
  add(record: SubmissionRecord): Promise<void>;
  get(id: string): Promise<SubmissionRecord | undefined>;
  update(record: SubmissionRecord): Promise<void>;
  /** All submissions with this status, oldest first (ties by id). */
  listByStatus(status: SubmissionStatus): Promise<SubmissionRecord[]>;
  /** An earlier, not reused "passed" or "rejected" verdict for the same locators, if any. */
  findReusable(key: string): Promise<SubmissionRecord | undefined>;
}

export class InMemorySubmissionStore implements SubmissionStore {
  private readonly records = new Map<string, SubmissionRecord>();

  async add(record: SubmissionRecord): Promise<void> {
    if (this.records.has(record.id)) throw new Error(`submission ${record.id} already exists`);
    this.records.set(record.id, structuredClone(record));
  }

  async get(id: string): Promise<SubmissionRecord | undefined> {
    const record = this.records.get(id);
    return record && structuredClone(record);
  }

  async update(record: SubmissionRecord): Promise<void> {
    if (!this.records.has(record.id)) throw new Error(`unknown submission ${record.id}`);
    this.records.set(record.id, structuredClone(record));
  }

  async listByStatus(status: SubmissionStatus): Promise<SubmissionRecord[]> {
    return [...this.records.values()]
      .filter((r) => r.status === status)
      .sort((a, b) => a.submittedAt - b.submittedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((r) => structuredClone(r));
  }

  async findReusable(key: string): Promise<SubmissionRecord | undefined> {
    const matches = [...this.records.values()]
      .filter((r) => r.key === key && r.status === 'done' && !r.reusedFrom && (r.result?.verdict === 'passed' || r.result?.verdict === 'rejected'))
      .sort((a, b) => a.submittedAt - b.submittedAt);
    return matches[0] && structuredClone(matches[0]);
  }
}
