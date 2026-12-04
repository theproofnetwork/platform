import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { settings } from '@/db/schema';
import { ApiError } from './api/errors';
import type { Executor, Tx } from './ledger';

/**
 * The two settings of the isolated market runner (#363, `market-runner.ts`), kept as the others are (`settings.ts`):
 * one row a key in the `settings` table, a JSON value, changed by an admin at `PATCH /api/v1/admin/settings` with no
 * deploy, a row that is no valid value counting as the default. This file alone knows their keys and types.
 *
 * - `market_runner_auto_orders_per_minute`: in mode `auto`, a market whose orders in the last minute are more than this
 *   goes through the queue. 0, the default, is never: `auto` then does nothing on its own.
 * - `market_runner_overrides`: market id to `inline` or `isolated`, for the markets an admin decided by hand. It wins
 *   over the threshold, and over mode `isolated`; mode `inline` (the Worker's setting) wins over it.
 *
 * Both are read by `market-runner.ts` and kept there a few seconds per isolate; no row, no change.
 */

export const RUNNER_AUTO_KEY = 'market_runner_auto_orders_per_minute';
export const RUNNER_OVERRIDES_KEY = 'market_runner_overrides';

export const RUNNER_AUTO_ORDERS_PER_MINUTE = { default: 0, min: 0, max: 100_000 } as const;
/** Kept small on purpose: an override is for the few markets that are busy, and the row is read by every Worker. */
export const MAX_RUNNER_OVERRIDES = 200;

export const RUNNER_CHOICES = ['inline', 'isolated'] as const;
export type RunnerChoice = (typeof RUNNER_CHOICES)[number];
export type RunnerOverrides = Record<string, RunnerChoice>;

export const isRunnerChoice = (value: unknown): value is RunnerChoice =>
  typeof value === 'string' && (RUNNER_CHOICES as readonly string[]).includes(value);

export const isAutoOrdersPerMinute = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= RUNNER_AUTO_ORDERS_PER_MINUTE.min &&
  value <= RUNNER_AUTO_ORDERS_PER_MINUTE.max;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function valueOf(database: Executor, key: string): Promise<unknown> {
  const [row] = await database.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
  return row?.value;
}

/** What is stored, less any entry that is no market id with a choice (written by hand): never a reason to refuse an order. */
export function cleanOverrides(value: unknown): RunnerOverrides {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const clean: RunnerOverrides = {};
  for (const [id, choice] of Object.entries(value)) {
    if (UUID.test(id) && isRunnerChoice(choice)) clean[id.toLowerCase()] = choice;
  }
  return clean;
}

export async function getRunnerAutoThreshold(database: Executor = getDb()): Promise<number> {
  const value = await valueOf(database, RUNNER_AUTO_KEY);
  return isAutoOrdersPerMinute(value) ? value : RUNNER_AUTO_ORDERS_PER_MINUTE.default;
}

export async function getRunnerOverrides(database: Executor = getDb()): Promise<RunnerOverrides> {
  return cleanOverrides(await valueOf(database, RUNNER_OVERRIDES_KEY));
}

/**
 * Applies a change to the overrides: each market id given is set to its choice, `null` takes it off, the others stay.
 * Returns what is stored then. In the caller's transaction, with the row locked, so that two admins' changes both apply.
 * Refuses (400) a change that leaves more than `MAX_RUNNER_OVERRIDES`; `overridesChangeError` checks the ids first.
 */
export async function mergeRunnerOverrides(
  tx: Tx,
  change: Record<string, RunnerChoice | null>,
  by: { id: string },
  now: Date,
): Promise<RunnerOverrides> {
  // The row has to exist to be locked: make it empty first, so that the first change is as safe as the second.
  await tx
    .insert(settings)
    .values({ key: RUNNER_OVERRIDES_KEY, value: {}, updatedAt: now, updatedBy: by.id })
    .onConflictDoNothing();
  const [row] = await tx
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, RUNNER_OVERRIDES_KEY))
    .for('update');
  const merged = cleanOverrides(row?.value);
  for (const [id, choice] of Object.entries(change)) {
    if (choice === null) delete merged[id.toLowerCase()];
    else merged[id.toLowerCase()] = choice;
  }
  if (Object.keys(merged).length > MAX_RUNNER_OVERRIDES) {
    throw new ApiError(400, 'validation_error', `at most ${MAX_RUNNER_OVERRIDES} markets can have an override`);
  }
  await tx
    .update(settings)
    .set({ value: merged, updatedAt: now, updatedBy: by.id })
    .where(eq(settings.key, RUNNER_OVERRIDES_KEY));
  return merged;
}

/** Whether a change names only market ids and choices (or null): the API's schema checks the shape, this the ids. */
export function overridesChangeError(change: Record<string, unknown>): string | null {
  for (const [id, choice] of Object.entries(change)) {
    if (!UUID.test(id)) return `marketRunnerOverrides names markets by their id, not "${id}"`;
    if (choice !== null && !isRunnerChoice(choice)) {
      return `marketRunnerOverrides is "inline" or "isolated" for a market, or null to remove it`;
    }
  }
  return null;
}
