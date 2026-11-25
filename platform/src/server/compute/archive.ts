import { createHash } from 'node:crypto';
import { and, asc, eq, gt, lt, lte, or, sql } from 'drizzle-orm';
import { archives, jobs, results, staleObjects, type Run, type StoredReport } from '@/db/verify-schema';
import type { StepReport } from '@/lib/contract';
import { baseGroup, type Plan, type PlannedStep } from '@/lib/contract/expand';
import type { Db, Executor, Tx } from '../ledger';
import { isolated } from './isolated';

/**
 * Archives: outputs that are kept between runs and only grow. An archive
 * belongs to one key, made from everything that decides what its step makes:
 * image, command, and the content of every input, where the content of
 * another archive is its key. Whoever can affect an archive is therefore part
 * of its key, however it came to be.
 *
 * What an item wants and its `value` aren't in the key: they only say how
 * much of it is needed.
 */

/** The key of a step's archive. Null without one, or while an input is missing. */
export function archiveKey(run: Run, plan: Plan, step: PlannedStep, reports: StepReport[]): string | null {
  const [output] = step.outputs;
  if (!output?.grows) return null;
  const inputs: [string, string][] = [];
  for (const [i, ref] of step.inputs.entries()) {
    const content = contentOf(run, plan, ref, reports);
    if (!content) return null;
    inputs.push([step.names[i], content]);
  }
  inputs.sort(([a], [b]) => (a < b ? -1 : 1));
  const { pids, seconds = null } = step.limits;
  const parts = [1, step.image, step.command, output.name, output.maxBytes, pids, seconds];
  // Without an item, a step reads what the run is about instead.
  // Only what isn't the standard, as that is in no older key: a smaller disk may not hold what a larger one made.
  const group = baseGroup(step.group);
  const disk = run.payload.resources[group]?.diskMb;
  const own = disk !== undefined && disk !== run.payload.manifest.groups[group]?.default.diskMb ? [{ disk }] : [];
  const about = step.item ? [sorted(step.item.key ?? null)] : [null, { params: sorted(run.payload.params) }];
  return hash([...parts, ...own, ...about, inputs]);
}

/** Whether an archive can be of use to other runs than those of one challenge or submission. */
export function isShared(step: PlannedStep): boolean {
  return step.item !== undefined && !step.inputs.some((ref) => ref.startsWith('job.'));
}

/**
 * The key of what a group makes: everything its steps can read decides it.
 * Null when its results aren't reused: those of checks, so that a verdict is
 * always fresh; evidence, which every run keeps its own of; and archives,
 * which have keys themselves.
 */
export function groupKey(run: Run, plan: Plan, group: string, reports: StepReport[]): string | null {
  const own = plan.steps.filter((s) => s.group === group);
  const names = new Set(own.map((s) => s.name));
  const parts: unknown[] = [];
  for (const step of own) {
    if (step.fetch || step.forEach || step.check || step.outputs.some((o) => o.grows)) return null;
    if (step.outputs.some((o) => plan.evidence.includes(`${step.name.split('-')[0]}.${o.name}`))) return null;
    const inputs: [string, string][] = [];
    for (const [i, ref] of step.inputs.entries()) {
      const content = names.has(ref.split('.')[0]) ? `own:${ref}` : contentOf(run, plan, ref, reports);
      if (!content) return null;
      inputs.push([step.names[i], content]);
    }
    inputs.sort(([a], [b]) => (a < b ? -1 : 1));
    const { pids, seconds = null } = step.limits;
    parts.push([step.name, step.image, step.command, step.outputs, pids, seconds, step.item ?? null, inputs]);
  }
  return hash(sorted(['group', 1, kept(plan, group), run.payload.params, parts]));
}

/** The outputs of a group that must be stored: others read them, or they stay. */
export function kept(plan: Plan, group: string): string[] {
  const own = plan.steps.filter((s) => s.group === group);
  // A step that isn't planned item by item yet reads from all items.
  const read = new Set(plan.steps.filter((s) => s.group !== group).flatMap((s) => s.inputs));
  return own.flatMap((s) =>
    s.outputs
      .filter((o) => {
        const base = `${s.name.split('-')[0]}.${o.name}`;
        return o.grows || plan.evidence.includes(base) || read.has(`${s.name}.${o.name}`) || read.has(base);
      })
      .map((o) => `${s.name}.${o.name}`),
  );
}

/** What a group made, if it was made lately and everything in it ended well. */
export async function resultsOf(tx: Executor, key: string, now: Date): Promise<StoredReport[] | null> {
  const [row] = await tx
    .select()
    .from(results)
    .where(and(eq(results.key, key), gt(results.usedAt, ago(IDLE_HALF_MS, now)), gt(results.madeAt, ago(OLD_MS, now))));
  return row ? row.reports.map((r) => ({ ...r, from: row.runId })) : null;
}

/** Keeps them for the next run. A log stays with the run it is of. */
export async function keepResults(tx: Tx, key: string, runId: string, reports: StepReport[], now: Date): Promise<void> {
  const row = { runId, reports: reports.map((r) => ({ ...r, log: undefined })), madeAt: now, usedAt: now };
  // What is there may have expired; what is newer is at least as good.
  await tx
    .insert(results)
    .values({ key, ...row })
    .onConflictDoUpdate({ target: results.key, set: row });
}

function ago(ms: number, now: Date): Date {
  return new Date(now.getTime() - ms);
}

function contentOf(run: Run, plan: Plan, ref: string, reports: StepReport[]): string | null {
  const [from, name] = ref.split('.');
  if (from === 'job') {
    const input = run.payload.inputs[name];
    // Of a repository, what it contains; its bundle may differ from copy to copy.
    if (input?.tree) return `tree:${input.tree}`;
    return input ? `file:${input.sha256}` : null;
  }
  const step = plan.steps.find((s) => s.name === from);
  const output = step?.outputs.find((o) => o.name === name);
  if (!step || !output) return null;
  if (output.grows) {
    const key = archiveKey(run, plan, step, reports);
    return key && `archive:${key}`;
  }
  const made = reports.find((r) => r.step === from)?.outputs.find((o) => o.name === name);
  if (!made) return null;
  // Of a repository, what it contains; its bundle may differ from copy to copy.
  const lock = step.fetch && reports.find((r) => r.step === step.fetch?.name)?.outputs[0]?.value;
  if (Array.isArray(lock) && name === 'bundle') {
    const entry = lock[Number(from.split('-')[1])] as { sha256?: string } | undefined;
    return entry?.sha256 ? `tree:${entry.sha256}` : null;
  }
  return `${output.tree ? 'tar' : 'file'}:${made.sha256}`;
}

/** The order of an object's members must not matter. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  const members = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return { members: members.map(([k, v]) => [k, sorted(v)]) };
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function archiveOf(tx: Executor, key: string) {
  const [row] = await tx.select().from(archives).where(eq(archives.key, key));
  return row as typeof row | undefined;
}

/** Makes the archive a step reported the current one, if it grew out of the current one. */
export async function growArchive(
  tx: Tx,
  key: string,
  from: string | null,
  made: { sha256: string; bytes: number; has?: string[] },
  now: Date,
  /** It is of use to other runs, and what was wanted is all in it. */
  complete: boolean,
): Promise<void> {
  const has = made.has ?? [];
  if (!from) {
    await tx.delete(staleObjects).where(eq(staleObjects.key, archiveObject(key, made.sha256)));
    await tx
      .insert(archives)
      .values({ key, sha256: made.sha256, bytes: BigInt(made.bytes), has, usedAt: now, madeAt: now, complete })
      .onConflictDoNothing();
    return;
  }
  const [row] = await tx.select().from(archives).where(eq(archives.key, key)).for('update');
  if (!row || row.sha256 !== from) return;
  if (made.sha256 !== from) await retire(tx, archiveObject(key, from), now);
  // The same files make the same object, so one that was on its way out may be back.
  await tx.delete(staleObjects).where(eq(staleObjects.key, archiveObject(key, made.sha256)));
  await tx
    .update(archives)
    .set({
      sha256: made.sha256,
      bytes: BigInt(made.bytes),
      has: [...new Set([...row.has, ...has])].sort(),
      usedAt: now,
      ...(made.sha256 === from ? {} : { madeAt: now }),
      complete: row.complete || complete,
    })
    .where(and(eq(archives.key, key), eq(archives.sha256, from)));
}

/** Named by its content: an archive a run uses stays what it was. */
export function archiveObject(key: string, sha256: string): string {
  return `cache/${key}/${sha256}.tar.zst`;
}

/** A run that uses an archive has read it by then. */
const KEEP_STALE_MS = 2 * 86_400_000;
/** Not used for this long, an archive may go when space is short. */
const IDLE_MS = 3_600_000;
/** What only one submission could use, or is half done, goes when it isn't used for this long, */
const IDLE_HALF_MS = 86_400_000;
/** or hasn't got any further for this long. */
const OLD_MS = 2 * 86_400_000;
/** What all archives together may take. */
export const ARCHIVES_MAX_BYTES = 100_000_000_000n;

async function retire(tx: Tx, object: string, now: Date): Promise<void> {
  const deleteAfter = new Date(now.getTime() + KEEP_STALE_MS);
  await tx
    .insert(staleObjects)
    .values({ key: object, deleteAfter })
    .onConflictDoUpdate({ target: staleObjects.key, set: { deleteAfter } });
}

/**
 * Frees space: forgets the archives that were least recently used until the
 * rest fits, and deletes objects whose time has come. An archive can always
 * be built again. Returns how many objects it deleted.
 */
export async function cleanArchives(
  database: Db,
  remove: (object: string) => Promise<void>,
  options: { maxBytes?: bigint; now?: Date } = {},
): Promise<number> {
  const { maxBytes = ARCHIVES_MAX_BYTES, now = new Date() } = options;
  await database.transaction(async (tx) => {
    const tooOld = (t: typeof archives | typeof results) =>
      or(lt(t.usedAt, ago(IDLE_HALF_MS, now)), lt(t.madeAt, ago(OLD_MS, now)));
    const gone = await tx
      .delete(archives)
      .where(
        and(
          eq(archives.complete, false),
          tooOld(archives),
          // One that a job grows right now gets its turn after that.
          sql`not exists (select 1 from ${jobs} busy where busy.archive_key = ${archives.key} and busy.status = 'leased')`,
        ),
      )
      .returning();
    for (const a of gone) await retire(tx, archiveObject(a.key, a.sha256), now);
    // Their objects are below `work/`, which the store clears itself, later.
    await tx.delete(results).where(tooOld(results));
    const all = await tx
      .select({ key: archives.key, sha256: archives.sha256, bytes: archives.bytes, usedAt: archives.usedAt })
      .from(archives)
      .orderBy(asc(archives.usedAt))
      .for('update');
    let total = all.reduce((sum, a) => sum + a.bytes, 0n);
    for (const a of all) {
      if (total <= maxBytes || now.getTime() - a.usedAt.getTime() < IDLE_MS) break;
      total -= a.bytes;
      await tx.delete(archives).where(eq(archives.key, a.key));
      await retire(tx, archiveObject(a.key, a.sha256), now);
    }
  });
  const due = await database.select().from(staleObjects).where(lte(staleObjects.deleteAfter, now)).limit(20);
  for (const { key } of due) {
    // One that can't be deleted holds up no other.
    await isolated(key, async () => {
      await remove(key);
      await database.delete(staleObjects).where(eq(staleObjects.key, key));
    });
  }
  return due.length;
}
