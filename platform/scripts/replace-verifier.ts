/**
 * Moves everything of one verifier to another and deletes the first: its challenges, markets, pending markets
 * and submissions, and the runs that checked its challenges. For before going live, when a new release of the
 * official verifier should take the old one's place everywhere (lean-v2-9 → lean-v2-10, issue #33). Once
 * markets are real, register a new release beside the old one instead (PRODUCTION.md, step 9): a market's
 * verifier is part of what was traded.
 *
 *   npm run verifier:replace -- --from lean-v2-9 --to lean-v2-10            # what it would move
 *   npm run verifier:replace -- --from lean-v2-9 --to lean-v2-10 --write    # moves it
 *
 * Only between two releases that judge challenges alike: the same `versions` (so the same Lean and exporter),
 * the same parameters, and `check_challenge` with the same results. Then a challenge's check by the old one
 * stands for the new one, and no challenge is checked again. Verdicts the old one gave stay as they are, now
 * under the new one's name. The new one must be ready (its images copied). One transaction.
 */
import 'dotenv/config';
import { isDeepStrictEqual } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { challenges, markets, pendingMarkets, submissions, verifiers, type Verifier } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import { CHECK_CHALLENGE } from '@/lib/contract';
import { requireReady } from '@/server/challenges';
import type { Db } from '@/server/ledger';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Why the new one can't take the old one's place, or null. */
export function unlike(from: Verifier, to: Verifier): string | null {
  if (from.id === to.id) return 'they are the same verifier';
  if (!isDeepStrictEqual(from.versions, to.versions)) return 'their versions differ';
  if (!isDeepStrictEqual(from.manifest.parameters, to.manifest.parameters)) return 'their parameters differ';
  const results = (v: Verifier) => Object.keys(v.manifest.entrypoints[CHECK_CHALLENGE]?.results ?? {}).sort();
  if (!isDeepStrictEqual(results(from), results(to))) return 'their checks of challenges make different results';
  return null;
}

/** Counts what `from` has; with `write`, moves it to `to` and deletes `from`. */
export async function replaceVerifier(from: Verifier, to: Verifier, db: Db, write: boolean) {
  const checks = sql`${runs.subject} like ${`challenge:%:${from.id}:%`}`;
  const counts = await db.execute<Record<string, number>>(sql`select
    (select count(*)::int from ${challenges} where verifier_id = ${from.id}) challenges,
    (select count(*)::int from ${markets} where verifier_id = ${from.id}) markets,
    (select count(*)::int from ${pendingMarkets} where verifier_id = ${from.id}) pending_markets,
    (select count(*)::int from ${submissions} where verifier_id = ${from.id}) submissions,
    (select count(*)::int from ${runs} where ${checks}) challenge_checks`);
  if (!write) return counts.rows[0];
  await db.transaction(async (tx) => {
    await tx.update(challenges).set({ verifierId: to.id }).where(eq(challenges.verifierId, from.id));
    await tx.update(markets).set({ verifierId: to.id }).where(eq(markets.verifierId, from.id));
    await tx.update(pendingMarkets).set({ verifierId: to.id }).where(eq(pendingMarkets.verifierId, from.id));
    await tx.update(submissions).set({ verifierId: to.id }).where(eq(submissions.verifierId, from.id));
    await tx
      .update(runs)
      .set({ subject: sql`replace(${runs.subject}, ${`:${from.id}:`}, ${`:${to.id}:`})` })
      .where(checks);
    await tx.update(verifiers).set({ official: true }).where(eq(verifiers.id, to.id));
    await tx.delete(verifiers).where(eq(verifiers.id, from.id));
  });
  return counts.rows[0];
}

async function main() {
  const fromSlug = arg('from');
  const toSlug = arg('to');
  const write = process.argv.includes('--write');
  if (!fromSlug || !toSlug) throw new Error('usage: npm run verifier:replace -- --from <slug> --to <slug> [--write]');
  const db = getDb();
  const bySlug = async (slug: string) => {
    const [row] = await db.select().from(verifiers).where(eq(verifiers.slug, slug));
    if (!row) throw new Error(`no verifier ${slug}`);
    return row;
  };
  const from = await bySlug(fromSlug);
  const to = await bySlug(toSlug);
  const problem = unlike(from, to);
  if (problem) throw new Error(`${toSlug} can't replace ${fromSlug}: ${problem}`);
  await requireReady(to, db, 'markets');

  const counts = await replaceVerifier(from, to, db, write);
  console.log(`${fromSlug} (${from.id}) → ${toSlug} (${to.id}):`, counts);
  if (!write) {
    console.log('nothing written; --write moves it');
    return;
  }
  console.log(`moved; ${fromSlug} deleted`);
}

if (process.argv[1]?.endsWith('replace-verifier.ts')) {
  main()
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => getPool().end());
}
