import { NextResponse } from 'next/server';
import { appliedMigration, checkDatabase } from '@/db';
import { runningVersion } from '@/server/version';

export const dynamic = 'force-dynamic';

/**
 * Liveness AND readiness, for the uptime monitor. It touches the database on
 * purpose: a Worker that is up with Postgres unreachable is the failure you
 * actually get, and a 200 that never reached Postgres would hide it. Also says
 * what is running, so a check (or a person) can tell which deploy answered,
 * and the newest migration the database has (`migration`, a journal `when`, or
 * null), which the deploy workflows check before they deploy (issue #241).
 */
export async function GET() {
  const { version, commit, startedAt } = runningVersion();
  const running = { version, commit, startedAt: startedAt.toISOString() };
  const headers = { 'Cache-Control': 'no-store' };
  // Both at once: `appliedMigration` never throws, so it needn't wait to hear the database is up.
  const [reachable, migration] = await Promise.all([
    checkDatabase().then(
      () => true,
      () => false,
    ),
    appliedMigration(),
  ]);
  if (!reachable)
    return NextResponse.json({ status: 'error', database: 'unreachable', ...running }, { status: 503, headers });
  return NextResponse.json({ status: 'ok', database: 'ok', migration, ...running }, { headers });
}
