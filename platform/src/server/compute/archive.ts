import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { archives, type Run } from '@/db/verify-schema';
import type { StepReport } from '@/lib/contract';
import type { Plan, PlannedStep } from '@/lib/contract/expand';
import type { Executor, Tx } from '../ledger';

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
  return hash([
    1,
    step.image,
    step.command,
    output.name,
    output.maxBytes,
    pids,
    seconds,
    sorted(step.item?.key ?? null),
    inputs,
  ]);
}

function contentOf(run: Run, plan: Plan, ref: string, reports: StepReport[]): string | null {
  const [from, name] = ref.split('.');
  if (from === 'job') {
    const input = run.payload.inputs[name];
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
): Promise<void> {
  const has = made.has ?? [];
  if (!from) {
    await tx
      .insert(archives)
      .values({ key, sha256: made.sha256, bytes: BigInt(made.bytes), has, usedAt: now })
      .onConflictDoNothing();
    return;
  }
  const [row] = await tx.select().from(archives).where(eq(archives.key, key)).for('update');
  if (!row || row.sha256 !== from) return;
  await tx
    .update(archives)
    .set({
      sha256: made.sha256,
      bytes: BigInt(made.bytes),
      has: [...new Set([...row.has, ...has])].sort(),
      usedAt: now,
    })
    .where(and(eq(archives.key, key), eq(archives.sha256, from)));
}

/** Named by its content: an archive a run uses stays what it was. */
export function archiveObject(key: string, sha256: string): string {
  return `cache/${key}/${sha256}.tar.zst`;
}
