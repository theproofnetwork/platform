import { createHash } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { fetches, runFetches, type Run } from '@/db/verify-schema';
import { Sources, type Fetch, type StepReport } from '@/lib/contract';
import type { Executor, Tx } from '../ledger';
import { runsFetchTooMuch, takeOver, usedUp, wantFetch } from './fetches';

/**
 * The repositories a step of a run asks for. Networkless steps make the list,
 * fetch nodes copy what is on it, and the lock says what was copied: from
 * then on, only its digests count.
 */

function listed(fetch: Fetch, reports: StepReport[]) {
  const [from, output] = fetch.list.split('.');
  const value = reports.find((r) => r.step === from)?.outputs.find((o) => o.name === output)?.value;
  const list = Sources.safeParse(value);
  if (!list.success) return { problem: 'invalid_list', message: `Step "${from}" made a list that isn't one.` };
  if (list.data.length > fetch.max) {
    return {
      problem: 'too_many_items',
      message: `The fetch "${fetch.name}" may get at most ${fetch.max} repositories.`,
    };
  }
  if (new Set(list.data.map((s) => s.name)).size !== list.data.length) {
    return { problem: 'invalid_list', message: `Step "${from}" listed a name twice.` };
  }
  return { list: list.data };
}

/** Asks for everything on the list. Nothing, when it can't be used: `settled` says so then. */
export async function askAll(tx: Executor, run: Run, fetch: Fetch, reports: StepReport[], now: Date): Promise<void> {
  if (await runsFetchTooMuch(tx, run.accountId, now)) return;
  const { list } = listed(fetch, reports);
  for (const [index, source] of (list ?? []).entries()) {
    const fetchId = await wantFetch(tx, { repoUrl: source.url, commit: source.commit }, run.accountId, now);
    await tx.insert(runFetches).values({ runId: run.id, step: fetch.name, index, fetchId });
  }
}

/** The reports of a fetch, once everything has come or something can't: its lock, and one per repository. */
export async function settled(
  tx: Tx,
  run: Run,
  name: string,
  reports: StepReport[],
  now: Date,
): Promise<StepReport[] | null> {
  const fetch = run.payload.manifest.entrypoints[run.entrypoint].fetches.find((f) => f.name === name);
  if (!fetch) throw new Error(`no fetch "${name}"`);
  const failed = (reason: string, message: string): StepReport[] => [
    { step: name, end: { kind: 'exited', code: 1 }, outputs: [], verdict: { status: 'decline', reason, message } },
  ];
  const asked = listed(fetch, reports);
  if (!asked.list) return failed(asked.problem, asked.message);
  const rows = await tx
    .select({ id: fetches.id, result: fetches.result, status: fetches.status })
    .from(runFetches)
    .innerJoin(fetches, eq(fetches.id, runFetches.fetchId))
    .where(and(eq(runFetches.runId, run.id), eq(runFetches.step, name)))
    .orderBy(asc(runFetches.index));
  if (rows.length === 0 && asked.list.length > 0) {
    return failed('too_many_fetches', 'Your runs have asked for too many repositories today.');
  }
  const lock = [];
  let waiting = rows.length !== asked.list.length;
  for (const [i, { result, status }] of rows.entries()) {
    if (status === 'failed' && result && 'error' in result) {
      const { url, commit } = asked.list[i];
      return failed(result.error, `${url} at ${commit} could not be copied: ${result.error}.`);
    }
    if (status !== 'done' || !result || 'error' in result) waiting = true;
    else lock.push({ ...asked.list[i], sha256: result.sha256, bundleSha256: result.bundleSha256, bytes: result.bytes });
  }
  const queued = waiting ? rows.filter((r) => r.status === 'queued') : [];
  if (queued.length > 0) {
    if (await usedUp(tx, run.accountId, true, now))
      return failed('too_many_fetches', 'Copying what your runs asked for has taken too long today.');
    // Somebody else asked first, and has used up their day since.
    for (const { id } of queued) await takeOver(tx, id, run.accountId, true, now);
  }
  if (waiting) return null;
  const ok = { kind: 'exited', code: 0 } as const;
  const value = lock.map(({ name, url, commit, sha256, bundleSha256 }) => ({
    name,
    url,
    commit,
    sha256,
    bundleSha256,
  }));
  const text = JSON.stringify(value);
  const sha256 = createHash('sha256').update(text).digest('hex');
  return [
    {
      step: name,
      end: ok,
      outputs: [{ name: 'lock', sha256, bytes: text.length, value }],
    },
    ...lock.map((l, i) => ({
      step: `${name}-${i}`,
      end: ok,
      outputs: [{ name: 'bundle', sha256: l.bundleSha256, bytes: l.bytes }],
    })),
  ];
}
