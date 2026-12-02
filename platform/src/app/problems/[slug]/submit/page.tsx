import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import type { MarketJson, PositionJson } from '@/components/market-types';
import { VERIFY_EXPORT } from '@/lib/contract';
import { queryString, submitPath } from '@/lib/paths';
import { SUBMISSIONS_PAGE, type SubmissionJson } from '@/lib/submissions';
import { toWire } from '@/server/api/http';
import { viewerFromHeaders } from '@/server/auth';
import { highlightedStatements } from '@/server/statements';
import {
  accountPositions,
  findProblem,
  findVerifier,
  listSubmissions,
  presentProblem,
  presentVerifierDetail,
  readerOf,
} from '@/server/views';
import { SubmitLive, type SubmitInitial } from './SubmitLive';

export const dynamic = 'force-dynamic';

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

async function find(params: Props['params']) {
  try {
    return await findProblem(decodeURIComponent((await params).slug));
  } catch {
    return null;
  }
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const problem = await find(params);
  return problem ? { title: `Submit a proof · P${problem.number} · qedmarket` } : {};
}

/**
 * Where a problem's proofs are submitted (issue #68): the form, what a pass
 * would resolve and pay the viewer, and every earlier submission that has not
 * closed a market. Its canonical path is `/problems/<number>/submit`. All of
 * it reads and writes through the public API: `GET /problems/{id}/submissions`,
 * `GET /verifiers/{id}` (whether it takes submissions now, issue #82) and
 * `POST /markets/{id}/submissions`.
 */
export default async function SubmitPage({ params, searchParams }: Props) {
  const found = await find(params);
  if (!found) notFound();
  const canonical = submitPath(found);
  if (`/problems/${(await params).slug}/submit` !== canonical) redirect(canonical + queryString(await searchParams));
  const problem = await presentProblem(found);

  // The fields each verifier wants of a submission, beside its repository, and whether it takes one now.
  const fields: SubmitInitial['fields'] = {};
  const challengeFields: SubmitInitial['challengeFields'] = {};
  const verifiers: SubmitInitial['verifiers'] = {};
  const exports: NonNullable<SubmitInitial['exports']> = {};
  for (const id of new Set(problem.markets.map((m) => m.verifier.id))) {
    const verifier = await findVerifier(id);
    if (!verifier) continue;
    const detail = await presentVerifierDetail(verifier);
    fields[id] = detail.parameters.submission.fields;
    challengeFields[id] = detail.parameters.challenge.fields;
    verifiers[id] = { state: detail.state, reason: detail.stateReason };
    exports[id] = VERIFY_EXPORT in verifier.manifest.entrypoints;
  }

  const viewer = await viewerFromHeaders(await headers());
  const account = viewer?.account ?? null;
  const ids = new Set(problem.markets.map((m) => m.id));
  const positions = account ? (await accountPositions(account.id)).filter((p) => ids.has(p.marketId)) : [];
  // The passed ones, and the viewer's own (all of them for an admin): issue #144.
  const submissions = await listSubmissions({ problemId: problem.id, limit: SUBMISSIONS_PAGE }, readerOf(viewer));
  const statements = await highlightedStatements(problem.markets.map((m) => m.challenge.id));

  const initial: SubmitInitial = {
    problem: {
      id: problem.id,
      number: problem.number,
      title: found.title,
      url: problem.url,
      markets: toWire(problem.markets) as MarketJson[],
    },
    fields,
    challengeFields,
    statements,
    verifiers,
    exports,
    submissions: toWire(submissions) as { items: SubmissionJson[]; nextCursor: string | null },
    viewer: { signedIn: account !== null, positions: toWire(positions) as PositionJson[] },
  };
  return (
    <main>
      <SubmitLive initial={initial} />
    </main>
  );
}
