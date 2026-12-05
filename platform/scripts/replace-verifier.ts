/**
 * Moves everything of one verifier to another and deletes the first: its challenges, markets, pending markets
 * and submissions, and the runs that checked its challenges. For before going live, when a new release of the
 * official verifier should take the old one's place everywhere (lean-v2-9 → lean-v2-10, issue #33; BACKEND.md,
 * Decisions). Once markets are real, register a new release beside the old one instead (PRODUCTION.md, step 9):
 * a market's verifier is part of what was traded.
 *
 *   npm run verifier:replace -- --by <admin handle> --from lean-v2-9 --to lean-v2-10            # what it would do
 *   npm run verifier:replace -- --by <admin handle> --from lean-v2-9 --to lean-v2-10 --write    # does it
 *
 * Only to a newer release that judges challenges alike: the same `versions` (so the same Lean and exporter), the
 * same parameters, and the same `check_challenge` apart from its images. Then a challenge's check by the old one
 * stands for the new one, and no challenge is checked again. It refuses while a run of the old one is going (its
 * verdict would come from the old release under the new one's name), and when the new one already has one of the
 * old one's challenges. Finished verdicts stay as they are, now under the new one's name. The new one must be
 * ready (its images copied) and becomes official if the old one was, recorded as `--by`'s doing. One transaction.
 */
import 'dotenv/config';
import { isDeepStrictEqual } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { accounts, challenges, markets, pendingMarkets, submissions, verifiers, type Verifier } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import { CHECK_CHALLENGE, type Manifest } from '@/lib/contract';
import { auditOfficial, requireReady, verifierState } from '@/server/challenges';
import * as events from '@/server/events';
import type { Db, Executor } from '@/server/ledger';

/** `--name value`; refuses a missing value or another flag in its place. */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const value = process.argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
  return value;
}

/** What a check of challenges is, without the images it runs: those differ between any two releases. */
function checkOf(manifest: Manifest) {
  const entry = manifest.entrypoints[CHECK_CHALLENGE];
  if (!entry) return null;
  const { steps, ...rest } = entry;
  return { ...rest, steps: steps.map((step) => ({ ...step, image: null })) };
}

/** Why `to` can't take `from`'s place, or null. */
export function unlike(from: Verifier, to: Verifier): string | null {
  if (from.id === to.id) return 'they are the same verifier';
  if (to.createdAt.getTime() < from.createdAt.getTime())
    return `it is older than ${from.slug}: --from and --to swapped?`;
  if (!isDeepStrictEqual(from.versions, to.versions)) return 'their versions differ';
  if (!isDeepStrictEqual(from.manifest.parameters, to.manifest.parameters)) return 'their parameters differ';
  if (!isDeepStrictEqual(from.manifest.submissionMethods, to.manifest.submissionMethods))
    return 'their submission methods differ';
  if (!isDeepStrictEqual(checkOf(from.manifest), checkOf(to.manifest))) return 'they check challenges differently';
  return null;
}

/** The old one's checks of challenges, by their run's subject (`compute/challenge.ts`). */
const checksOf = (from: Verifier) => sql`${runs.subject} like ${`challenge:%:${from.id}:%`}`;

/** What would stop the move: runs of `from` still going, and challenges `to` has already. */
export async function obstacles(from: Verifier, to: Verifier, db: Executor) {
  const running = await db.execute<{ n: number }>(sql`select count(*)::int n from ${runs} r
    where r.status = 'running' and (r.subject like ${`challenge:%:${from.id}:%`}
      or exists (select 1 from ${submissions} s where s.verifier_id = ${from.id}
        and (r.subject = 'submission:' || s.id or r.subject like 'submission:' || s.id || ':%')))`);
  const twice = await db.execute<{ slug: string }>(sql`select a.slug from ${challenges} a join ${challenges} b
    on b.verifier_id = ${to.id} and coalesce(b.repo_url, '') = coalesce(a.repo_url, '')
    and coalesce(b.commit, '') = coalesce(a.commit, '') and md5(b.params::text) = md5(a.params::text)
    where a.verifier_id = ${from.id}`);
  return { running: running.rows[0].n, alreadyThere: twice.rows.map((r) => r.slug) };
}

/** Counts what `from` has. */
export async function counts(from: Verifier, db: Executor) {
  const rows = await db.execute<Record<string, number>>(sql`select
    (select count(*)::int from ${challenges} where verifier_id = ${from.id}) challenges,
    (select count(*)::int from ${markets} where verifier_id = ${from.id}) markets,
    (select count(*)::int from ${pendingMarkets} where verifier_id = ${from.id}) pending_markets,
    (select count(*)::int from ${submissions} where verifier_id = ${from.id}) submissions,
    (select count(*)::int from ${runs} where ${checksOf(from)}) challenge_checks`);
  return rows.rows[0];
}

/** Moves everything of `from` to `to` and deletes `from`; returns what it moved. Refuses as `obstacles` says. */
export async function replaceVerifier(from: Verifier, to: Verifier, byId: string, db: Db) {
  const problem = unlike(from, to);
  if (problem) throw new Error(`${to.slug} can't replace ${from.slug}: ${problem}`);
  await requireReady(to, db, 'markets');
  const { moved, promoted } = await db.transaction(async (tx) => {
    // Nothing new on either while it moves: a submission or a market takes the verifier's row first.
    await tx
      .select()
      .from(verifiers)
      .where(sql`${verifiers.id} in (${from.id}, ${to.id})`)
      .for('update');
    const { running, alreadyThere } = await obstacles(from, to, tx);
    if (running > 0) throw new Error(`${running} runs of ${from.slug} are still going: wait for them`);
    if (alreadyThere.length > 0) throw new Error(`${to.slug} has these challenges already: ${alreadyThere.join(', ')}`);
    const moved = {
      challenges: (await tx.update(challenges).set({ verifierId: to.id }).where(eq(challenges.verifierId, from.id)))
        .rowCount,
      markets: (await tx.update(markets).set({ verifierId: to.id }).where(eq(markets.verifierId, from.id))).rowCount,
      pending_markets: (
        await tx.update(pendingMarkets).set({ verifierId: to.id }).where(eq(pendingMarkets.verifierId, from.id))
      ).rowCount,
      submissions: (await tx.update(submissions).set({ verifierId: to.id }).where(eq(submissions.verifierId, from.id)))
        .rowCount,
      challenge_checks: (
        await tx
          .update(runs)
          .set({ subject: sql`replace(${runs.subject}, ${`:${from.id}:`}, ${`:${to.id}:`})` })
          .where(checksOf(from))
      ).rowCount,
    };
    // Official if the old one was, never more.
    const [promoted] = from.official
      ? await tx.update(verifiers).set({ official: true }).where(eq(verifiers.id, to.id)).returning()
      : [to];
    await tx.delete(verifiers).where(eq(verifiers.id, from.id));
    return { moved, promoted };
  });
  // After the commit, as `setVerifierOfficial` does: who did it, and what it was.
  auditOfficial(promoted, to.official, byId);
  events.log('verifier.replaced', { accountId: byId });
  console.info(
    JSON.stringify({
      level: 'info',
      msg: 'verifier replaced',
      from: from.slug,
      fromId: from.id,
      to: to.slug,
      toId: to.id,
      by: byId,
      moved,
    }),
  );
  return moved;
}

async function main() {
  const by = arg('by');
  const fromSlug = arg('from');
  const toSlug = arg('to');
  const write = process.argv.includes('--write');
  if (!by || !fromSlug || !toSlug) {
    throw new Error('usage: npm run verifier:replace -- --by <admin handle> --from <slug> --to <slug> [--write]');
  }
  const db = getDb();
  const [admin] = await db.select().from(accounts).where(eq(accounts.handle, by));
  if (!admin) throw new Error(`no account with the handle ${by}`);
  const bySlug = async (slug: string) => {
    const [row] = await db.select().from(verifiers).where(eq(verifiers.slug, slug));
    if (!row) throw new Error(`no verifier ${slug}`);
    return row;
  };
  const from = await bySlug(fromSlug);
  const to = await bySlug(toSlug);
  if (!write) {
    // Reads only: `requireReady` would ask for the images to be copied.
    console.log(`${fromSlug} (${from.id}) → ${toSlug} (${to.id})`);
    console.log('would move:', await counts(from, db));
    console.log('obstacles:', await obstacles(from, to, db));
    console.log(`${toSlug} is ${(await verifierState(to, db)).state}; ${unlike(from, to) ?? 'alike'}`);
    console.log('nothing written; --write does it');
    return;
  }
  console.log('moved:', await replaceVerifier(from, to, admin.id, db));
  console.log(`${fromSlug} deleted`);
}

if (process.argv[1]?.endsWith('replace-verifier.ts')) {
  main()
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => getPool().end());
}
