import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import type { CommentEntryJson, FillJson, MarketJson, PositionJson, ProblemJson } from '@/components/market-types';
import { COMMENT_PAGE } from '@/lib/comment-limits';
import { plainPreview } from '@/lib/markdown-tree';
import { COMMENT_IMAGE, commentImagePath, problemPath, queryString, UUID } from '@/lib/paths';
import { toWire } from '@/server/api/http';
import { viewerFromHeaders } from '@/server/auth';
import { commentThread, getCommentEntry, listCommentFeed, listComments } from '@/server/comments';
import { cardsFor } from '@/server/cards';
import { pageUrl } from '@/server/site';
import { highlightedStatements } from '@/server/statements';
import type { SubmissionJson } from '@/lib/submissions';
import {
  accountPositions,
  findProblem,
  isFollowing,
  listMarkets,
  listSubmissions,
  marketOrders,
  presentProblem,
  readerOf,
} from '@/server/views';
import type { CommentListJson, CommentThreadJson } from './Comments';
import { ProblemLive, type Initial } from './ProblemLive';

export const dynamic = 'force-dynamic';

/** At most this many of each kind of link; the rest are in the API. */
const LINKS_SHOWN = 20;

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/** The problem a path segment names: by number (its canonical page), slug or id. */
async function find(params: Props['params']) {
  let ref: string;
  try {
    ref = decodeURIComponent((await params).slug);
  } catch {
    return null;
  }
  return findProblem(ref);
}

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const problem = await find(params);
  if (!problem) return {};
  const title = `${(await presentProblem(problem)).question} · P${problem.number} · qedmarket`;
  const linked = (await searchParams).comment;
  const comment =
    typeof linked === 'string' && UUID.test(linked.toLowerCase()) ? await getCommentEntry(linked.toLowerCase()) : null;
  if (!comment || comment.problem.id !== problem.id) return { title };
  // A comment's link (issue #37) previews as the comment: who wrote it, their stake, what they wrote.
  const heading = `${comment.author.displayName} on P${problem.number}: ${problem.title}`;
  const description = plainPreview(comment.body, 200);
  const image = { url: pageUrl(commentImagePath(comment.id)), ...COMMENT_IMAGE, alt: `${heading}: ${description}` };
  return {
    title,
    openGraph: {
      type: 'article',
      siteName: 'qedmarket',
      url: comment.url,
      title: heading,
      description,
      images: [image],
    },
    twitter: { card: 'summary_large_image', title: heading, description, images: [image] },
  };
}

/**
 * A problem's page: its question, every market on it in one chart, a trade
 * box that picks the market, and the problem's discussion. The first render
 * reads what the public API would return (in its wire form); from then on
 * `ProblemLive` polls `/api/v1` itself. `?market=<slug>` picks the market the
 * trade box opens on, and `?comment=<id>` a comment to show highlighted with
 * its thread (where `/comments/<id>` sends a person; issue #37).
 *
 * Its canonical path is `/problems/<number>` (`lib/links.ts` `problemPath`,
 * issue #38); `/problems/<slug>` and `/problems/<id>`, as older links have
 * them, redirect there with their query.
 */
export default async function ProblemPage({ params, searchParams }: Props) {
  const found = await find(params);
  if (!found) notFound();
  const query = await searchParams;
  const canonical = problemPath(found);
  if (`/problems/${(await params).slug}` !== canonical) redirect(canonical + queryString(query));
  const problem = await presentProblem(found);
  const wanted = query.market;

  const fills: Record<string, FillJson[]> = {};
  for (const m of problem.markets) fills[m.id] = toWire(await allOrders(m.id)) as FillJson[];

  const viewer = await viewerFromHeaders(await headers());
  const account = viewer?.account ?? null;
  const ids = new Set(problem.markets.map((m) => m.id));
  const positions = account ? (await accountPositions(account.id)).filter((p) => ids.has(p.marketId)) : [];
  const following = account ? await isFollowing(account.id, problem.id) : false;
  const comments = await listComments(problem.id, {
    limit: COMMENT_PAGE,
    sort: 'relevant',
    viewerAccountId: account?.id ?? null,
  });
  // A linked comment, if it is on this problem: anything else is ignored.
  const linkedId = typeof query.comment === 'string' ? query.comment.toLowerCase() : null;
  const thread = linkedId && UUID.test(linkedId) ? await commentThread(linkedId, account?.id ?? null) : null;
  const linked = thread && thread.problemId === problem.id ? thread : null;

  // The Lean statement of each challenge the markets are on: usually one.
  const statements = await highlightedStatements(problem.markets.map((m) => m.challenge.id));

  // How the problem links to others (`server/links.ts`): one market per problem.
  const linkFilter = { status: 'all', grouped: true, limit: LINKS_SHOWN, summary: true } as const;
  const [outgoing, incoming, mentionedIn] = await Promise.all([
    listMarkets({ ...linkFilter, linkedFrom: problem.id }),
    listMarkets({ ...linkFilter, linksTo: problem.id }),
    listCommentFeed({ linksTo: problem.id, limit: LINKS_SHOWN }),
  ]);

  // Related problems as cards: what it links to, then what links to it, each once.
  const seen = new Set<string>([problem.id]);
  const relatedRows = [...outgoing.items, ...incoming.items].filter(
    (m) => !seen.has(m.problem.id) && (seen.add(m.problem.id), true),
  );
  const related = await cardsFor(relatedRows);

  // Solved (#78): the first proof that passed on one of its markets' challenge and verifier. Newest first, so the last.
  const passed = await listSubmissions({ problemId: problem.id, status: 'passed', limit: 100 }, readerOf(viewer));
  const proof = passed.items.at(-1) ?? null;
  // The viewer's own submissions on it (#78), for the list under their positions.
  const mine = account
    ? await listSubmissions({ problemId: problem.id, accountId: account.id, limit: 50 }, readerOf(viewer))
    : null;

  const initial: Initial = {
    problem: toWire(problem) as ProblemJson,
    fills,
    statements,
    selected: typeof wanted === 'string' ? wanted : null,
    stake: typeof query.stake === 'string' ? query.stake : null,
    comments: toWire(comments) as CommentListJson,
    linked: linked && (toWire(linked) as CommentThreadJson),
    related,
    solution: proof && (toWire(proof) as SubmissionJson),
    links: {
      outgoing: toWire(outgoing.items) as MarketJson[],
      incoming: toWire(incoming.items) as MarketJson[],
      mentionedIn: toWire(mentionedIn.items) as CommentEntryJson[],
    },
    viewer: {
      signedIn: account !== null,
      handle: account?.handle ?? null,
      balanceMicro: account ? account.balanceMicro.toString() : null,
      following,
      positions: toWire(positions) as PositionJson[],
      canTag: viewer !== null && (viewer.isAdmin || found.createdBy === viewer.account.id),
      isAdmin: viewer?.isAdmin ?? false,
      proLayout: account?.proLayout ?? false,
      submissions: mine ? (toWire(mine.items) as SubmissionJson[]) : [],
    },
  };

  return (
    <main>
      <ProblemLive initial={initial} />
    </main>
  );
}

/** Every fill of a market, oldest first. */
async function allOrders(marketId: string): Promise<unknown[]> {
  const out: unknown[] = [];
  let after: string | undefined;
  do {
    const page = await marketOrders(marketId, { after, limit: 500 });
    out.push(...page.items);
    after = page.nextCursor ?? undefined;
  } while (after);
  return out;
}
