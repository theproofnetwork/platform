/**
 * Where submissions and their state live. In memory for now; a Postgres
 * implementation (ai-notes/architecture.md: the queue is a Postgres table)
 * replaces it behind the same interface.
 */
import type { Job, Verdict } from './contract.ts';
import type { LocatorName } from './locators.ts';
import type { RunResult } from './run-once.ts';

export interface FinalResult {
  verdict: Verdict;
  reason: string;
  message: string;
  evidenceUrl: string;
  decidedAt: string;
}

export type SubmissionStatus =
  /** Waiting for a run: the first, the confirming second, or a retry. */
  | 'queued'
  | 'running'
  | 'done'
  /** A locator's content no longer matches its hash; nothing ran. */
  | 'tampered'
  /** Failures on our side used up all retries; operators were alarmed. */
  | 'stalled';

export interface SubmissionRecord {
  id: string;
  job: Job;
  /** Identifies "the same locators" (F-003-AC8). */
  key: string;
  submittedAt: number;
  status: SubmissionStatus;
  /** The first run, once it passed and waits for its confirming second run. */
  firstRun?: RunResult;
  infraFailures: number;
  result?: FinalResult;
  tamperedLocator?: LocatorName;
  /** Set when the verdict was reused from an earlier submission. */
  reusedFrom?: string;
}

export interface SubmissionStore {
  add(record: SubmissionRecord): Promise<void>;
  get(id: string): Promise<SubmissionRecord | undefined>;
  update(record: SubmissionRecord): Promise<void>;
  /** Queued submissions, oldest first. */
  queued(): Promise<SubmissionRecord[]>;
  /** All submissions with this status, oldest first. */
  listByStatus(status: SubmissionStatus): Promise<SubmissionRecord[]>;
  /** An earlier "passed" or "rejected" verdict for the same locators, if any. */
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

  async queued(): Promise<SubmissionRecord[]> {
    return this.listByStatus('queued');
  }

  async listByStatus(status: SubmissionStatus): Promise<SubmissionRecord[]> {
    return [...this.records.values()]
      .filter((r) => r.status === status)
      .sort((a, b) => a.submittedAt - b.submittedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((r) => structuredClone(r));
  }

  async findReusable(key: string): Promise<SubmissionRecord | undefined> {
    for (const r of this.records.values()) {
      if (r.key === key && r.status === 'done' && !r.reusedFrom && (r.result?.verdict === 'passed' || r.result?.verdict === 'rejected')) {
        return structuredClone(r);
      }
    }
    return undefined;
  }
}
