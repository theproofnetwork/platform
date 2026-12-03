import { eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { getDb } from '@/db';
import { verifiers, type Verifier } from '@/db/schema';
import { ApiError } from './api/errors';
import { EngineError } from './errors';
import * as events from './events';
import type { Db, Executor } from './ledger';

/**
 * Deprecating a verifier (issue #154), next to blocking it (`market-admin.ts`, issue #16). When a new version of a
 * verifier is published, the old one should take no new challenges and no new markets, while the markets already
 * on it go on as they were: people bet on them, under that verifier. So a deprecation refuses only what is new
 * (`requireCurrent`, `verifier_deprecated`); it pauses nothing and changes nothing for submissions, verdicts or
 * resolution. A block, by contrast, pauses every market of the verifier.
 */

const successors = alias(verifiers, 'successor');

/**
 * Refuses a new challenge or a new market on a deprecated verifier, naming its successor if it has one. Called by
 * `createChallenge`, `createMarket` (so also when a pending market would open) and `POST /markets` before it asks
 * for a pending market.
 */
export async function requireCurrent(database: Executor, verifierId: string): Promise<void> {
  const [row] = await database
    .select({
      deprecatedAt: verifiers.deprecatedAt,
      reason: verifiers.deprecatedReason,
      successor: { id: successors.id, slug: successors.slug },
    })
    .from(verifiers)
    .leftJoin(successors, eq(successors.id, verifiers.successorId))
    .where(eq(verifiers.id, verifierId));
  if (!row?.deprecatedAt) return;
  const why = row.reason ? `: ${row.reason}` : '';
  const instead = row.successor ? `; use ${row.successor.slug} instead` : '';
  throw new EngineError(
    'verifier_deprecated',
    `this verifier is deprecated and takes no new challenges or markets${why}${instead}`,
    row.successor ? { successor: row.successor } : undefined,
  );
}

/** A deprecation: why, and the verifier that replaces it, both optional. */
export interface Deprecation {
  reason: string | null;
  successorId: string | null;
}

/**
 * Deprecates a verifier, or undoes it (`null`); admins only (the route checks). Its markets aren't touched. The
 * first deprecation's time and admin are kept when an admin deprecates it again, which changes only the reason and
 * the successor. Each change is an event and a JSON line in the logs, with who did it.
 */
export async function setDeprecated(
  id: string,
  deprecation: Deprecation | null,
  by: string,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<Verifier> {
  if (deprecation?.successorId === id) {
    throw new ApiError(400, 'validation_error', 'successor: a verifier can’t succeed itself');
  }
  const { before, after } = await database.transaction(async (tx) => {
    const [row] = await tx.select().from(verifiers).where(eq(verifiers.id, id)).for('update');
    if (!row) throw new ApiError(404, 'not_found', 'no such verifier');
    if (deprecation?.successorId) {
      const [successor] = await tx.select().from(verifiers).where(eq(verifiers.id, deprecation.successorId));
      if (!successor) throw new ApiError(404, 'not_found', 'no such successor');
      if (successor.deprecatedAt) {
        throw new ApiError(400, 'validation_error', 'successor: that verifier is deprecated too');
      }
    }
    const [updated] = await tx
      .update(verifiers)
      .set(
        deprecation
          ? {
              deprecatedAt: row.deprecatedAt ?? now,
              deprecatedBy: row.deprecatedAt ? row.deprecatedBy : by,
              deprecatedReason: deprecation.reason,
              successorId: deprecation.successorId,
            }
          : { deprecatedAt: null, deprecatedBy: null, deprecatedReason: null, successorId: null },
      )
      .where(eq(verifiers.id, id))
      .returning();
    return { before: row, after: updated };
  });
  auditDeprecation(before, after, by);
  return after;
}

function auditDeprecation(before: Verifier, after: Verifier, by: string): void {
  const unchanged =
    before.deprecatedAt?.getTime() === after.deprecatedAt?.getTime() &&
    before.deprecatedReason === after.deprecatedReason &&
    before.successorId === after.successorId;
  if (unchanged) return;
  events.log(after.deprecatedAt ? 'verifier.deprecated' : 'verifier.undeprecated', { accountId: by });
  console.info(
    JSON.stringify({
      level: 'info',
      msg: after.deprecatedAt ? 'verifier deprecated' : 'verifier deprecation undone',
      verifier: after.slug,
      id: after.id,
      reason: after.deprecatedReason,
      successor: after.successorId,
      by,
    }),
  );
}

/** What the API shows of it (`deprecated` on `Verifier`): null while it isn't. Who did it stays in the database. */
export function presentDeprecation(v: Verifier) {
  return v.deprecatedAt ? { at: v.deprecatedAt, reason: v.deprecatedReason, successorId: v.successorId } : null;
}
