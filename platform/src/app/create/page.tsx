import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { cardVerifier } from '@/lib/cards';
import { CHECK_CHALLENGE } from '@/lib/contract';
import { pickOrder, type CreateVerifier, type PendingMarketJson } from '@/lib/create-market';
import { toWire } from '@/server/api/http';
import { viewerFromHeaders } from '@/server/auth';
import { marketCollateralMicro } from '@/server/engine';
import { pendingMarketsOf, presentPendingMarket } from '@/server/pending-markets';
import { findProblem, findVerifier, listVerifiers, presentProblem } from '@/server/views';
import { CreateLive, type AnotherTarget, type CreateInitial } from './CreateLive';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Open a market · qedmarket' };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** Whether a verifier checks a challenge before its first market (then the market is pending a while). */
async function checks(verifierId: string): Promise<boolean> {
  const v = await findVerifier(verifierId);
  return !!v?.manifest.entrypoints[CHECK_CHALLENGE];
}

/**
 * The Create tab (issue #72): open a market on a new statement, or, from a
 * problem's page (`?problem=<number>`), another market on one of its
 * statements with a new due date. Everything goes through `POST /markets`;
 * when the verifier must check the statement first, the answer is a pending
 * market, followed on `/create/<id>`.
 */
export default async function CreatePage({ searchParams }: Props) {
  const query = await searchParams;
  const viewer = await viewerFromHeaders(await headers());
  const account = viewer?.account ?? null;

  const listed = (await listVerifiers()).items;
  const ready = listed.filter((v) => v.state === 'ready');
  // Ready ones, and those being prepared, which take markets in a few minutes.
  const usable = pickOrder(
    listed.filter(
      (v): v is typeof v & { state: 'ready' | 'preparing' } => v.state === 'ready' || v.state === 'preparing',
    ),
  );
  const verifiers: CreateVerifier[] = await Promise.all(
    usable.map(async (v) => ({
      id: v.id,
      slug: v.slug,
      name: v.name,
      description: v.description,
      source: v.parameters.challenge.source,
      fields: v.parameters.challenge.fields,
      checks: await checks(v.id),
      state: v.state,
      card: cardVerifier(v),
    })),
  );

  let another: CreateInitial['another'] = null;
  const ref = typeof query.problem === 'string' ? query.problem : null;
  if (ref) {
    const found = await findProblem(ref).catch(() => null);
    if (!found) notFound();
    const problem = await presentProblem(found);
    // One target per statement the problem's markets are on.
    const targets = new Map<string, AnotherTarget>();
    for (const m of problem.markets) {
      const key = `${m.challenge.id}:${m.verifier.id}`;
      const t = targets.get(key) ?? {
        challengeId: m.challenge.id,
        title: m.challenge.title,
        verifier: m.verifier.name,
        ready: ready.some((v) => v.id === m.verifier.id),
        checks: await checks(m.verifier.id),
        dues: [],
      };
      t.dues.push(toWire(m.dueAt) as string);
      targets.set(key, t);
    }
    another = {
      problem: { id: problem.id, number: problem.number, title: found.title, url: problem.url },
      targets: [...targets.values()],
    };
  }

  const pending = account
    ? await Promise.all((await pendingMarketsOf(account.id, 20)).map((r) => presentPendingMarket(r)))
    : [];

  const initial: CreateInitial = {
    verifiers,
    another,
    collateralMicro: marketCollateralMicro().toString(),
    viewer: {
      signedIn: account !== null,
      balanceMicro: account ? account.balanceMicro.toString() : null,
    },
    pending: toWire(pending) as PendingMarketJson[],
  };
  return (
    <main>
      <CreateLive initial={initial} />
    </main>
  );
}
