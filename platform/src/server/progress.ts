import { sql } from 'drizzle-orm';
import type { Submission } from '@/db/schema';
import type { Entrypoint } from '@/lib/contract';
import { summarize, type RunProgress, type StepRow } from '@/lib/run-progress';
import { subjectOf } from './compute/submission';
import type { Executor } from './ledger';

/** The statuses in which a submission waits for its run (#301): only they have a progress. */
const WAITING: readonly Submission['status'][] = ['queued', 'verifying', 'stalled'];

/**
 * The progress of the runs of those `submissions` that wait for a verdict (#301), by submission id: one query,
 * none when no submission waits. A submission without a run yet (being copied, held) has none. The caller has
 * checked that its reader may see them (`visibleSubmissions`); only waiting submissions get one, and those only
 * their submitter and admins see (issue #144).
 *
 * Its run is its latest attempt: `submission:<id>`, then `:1`, `:2`… after an operator's retries (#109), found one
 * by one on the unique index of `runs.subject`, as a prefix match couldn't use it. Of each step's report only how
 * it ended, the recorded execution time, and the lengths of its JSON lists are read.
 */
export async function progressOf(
  submissions: Pick<Submission, 'id' | 'status' | 'heldAt'>[],
  database: Executor,
): Promise<Map<string, RunProgress>> {
  const waiting = submissions.filter((s) => WAITING.includes(s.status) && s.heldAt === null);
  if (waiting.length === 0) return new Map();
  const bases = waiting.map((s) => subjectOf(s.id));
  const { rows } = await database.execute<{
    base: string;
    status: 'running' | 'done' | 'stalled';
    entry: Pick<Entrypoint, 'steps' | 'fetches'> | null;
    steps: StepRow[];
  }>(sql`
    with recursive chain(base, n, id) as (
      select r.subject, 0, r.id from verify.runs r where r.subject in ${bases}
      union all
      select c.base, c.n + 1, r.id from chain c join verify.runs r on r.subject = c.base || ':' || (c.n + 1)
    ), latest as (
      select distinct on (base) base, id from chain order by base, n desc
    )
    select l.base, r.status, r.payload->'manifest'->'entrypoints'->r.entrypoint as entry,
      coalesce((
        select json_agg(json_build_object(
          'name', s.name,
          'end', s.report->'end',
          'job', j.status,
          'ms', s.report->'ms',
          'startedAt', to_char(j.started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'lengths', (
            select json_object_agg(o->>'name', jsonb_array_length(o->'value'))
            from jsonb_array_elements(s.report->'outputs') o
            where jsonb_typeof(o->'value') = 'array'
          )
        ))
        from verify.steps s left join verify.jobs j on j.id = s.job_id
        where s.run_id = r.id
      ), '[]'::json) as steps
    from latest l join verify.runs r on r.id = l.id`);
  const out = new Map<string, RunProgress>();
  for (const row of rows) {
    if (!row.entry) continue;
    out.set(row.base.slice('submission:'.length), summarize(row.entry, row.status, row.steps));
  }
  return out;
}
