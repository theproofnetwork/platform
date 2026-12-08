import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { Suspense } from 'react';
import { notFound, redirect } from 'next/navigation';
import type { CommentEntryJson, FillJson, MarketJson, PositionJson, ProblemJson } from '@/components/market-types';
import { COMMENT_PAGE } from '@/lib/comment-limits';
import { agentAlternates } from '@/lib/crawlers';
import { plainPreview } from '@/lib/markdown-tree';
import { COMMENT_IMAGE, commentImagePath, problemPath, queryString, UUID } from '@/lib/paths';
import { toWire } from '@/server/api/http';
import type { DailyBonusStatusJson } from '@/lib/daily-bonus';
import { dailyBonusStatus } from '@/server/trading-days';
import { viewerFromHeaders } from '@/server/auth';
import { commentThread, getCommentEntry, listCommentFeed, listComments } from '@/server/comments';
import { cardsFor } from '@/server/cards';
import { ProblemSkeleton } from '@/components/Skeleton';
import { pageUrl } from '@/server/site';
import { highlightedStatements } from '@/server/statements';
import { MY_SUBMISSIONS_SHOWN, type SubmissionJson } from '@/lib/submissions';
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
import { plainTitle } from '@/lib/title-math';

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
  const question = plainTitle((await presentProblem(problem)).question);
  const title = `${question} · P${problem.number} · qedmarket`;
  // One URL for search engines (#450): a market picked (`?market=`) or a comment linked is the same page.
  const alternates = agentAlternates(pageUrl(problemPath(problem)));
  const linked = (await searchParams).comment;
  const comment =
    typeof linked === 'string' && UUID.test(linked.toLowerCase()) ? await getCommentEntry(linked.toLowerCase()) : null;
  // A comment an admin removed (#314) previews as the problem: its text is never served.
  if (!comment || comment.removed || comment.problem.id !== problem.id) {
    // The problem's own preview: its question, the price and a chart of every market on it (`./image`).
    const description =
      plainPreview(problem.description ?? '', 200) || 'A prediction market settled by a machine-checked solution.';
    const image = {
      url: pageUrl(`${problemPath(problem)}/image`),
      ...COMMENT_IMAGE,
      alt: `${question}: the price of YES on each market over time`,
    };
    return {
      title,
      description,
      alternates,
      openGraph: {
        type: 'website',
        siteName: 'qedmarket',
        url: pageUrl(problemPath(problem)),
        title: question,
        description,
        images: [image],
      },
      twitter: { card: 'summary_large_image', title: question, description, images: [image] },
    };
  }
  // A comment's link (issue #37) previews as the comment: who wrote it, their stake, what they wrote.
  const heading = `${comment.author.displayName} on P${problem.number}: ${plainTitle(problem.title)}`;
  const description = plainPreview(comment.body, 200);
  const image = { url: pageUrl(commentImagePath(comment.id)), ...COMMENT_IMAGE, alt: `${heading}: ${description}` };
  return {
    title,
    alternates,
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
  // Found and at its canonical path: the page is sent from here on, its frame at once and the rest when read (#289).
  // The lookup above stays outside, so a missing problem is a real 404 and an old path a real redirect.
  return (
    <main>
      <Suspense fallback={<ProblemSkeleton />}>
        <ProblemContent found={found} query={query} />
      </Suspense>
    </main>
  );
}

/** Everything the page reads about the problem and its viewer, for `ProblemLive`. */
async function ProblemContent({
  found,
  query,
}: {
  found: NonNullable<Awaited<ReturnType<typeof find>>>;
  query: Record<string, string | string[] | undefined>;
}) {
  const wanted = query.market;
  const linkedId = typeof query.comment === 'string' ? query.comment.toLowerCase() : null;

  // Each read starts as soon as what it needs is known, and they all run together: the database is a round trip
  // away, and one after another they would add up to seconds.
  const problemRead = presentProblem(found);
  const viewerRead = headers().then(viewerFromHeaders);
  const accountRead = viewerRead.then((v) => v?.account ?? null);
  // Where the daily trading bonus stands for the viewer (#223), for the line in the trade box; read beside the rest.
  const bonusRead = accountRead.then((a) => (a ? dailyBonusStatus(a) : null));
  // How the problem links to others (`server/links.ts`): one market per problem.
  const linkFilter = { status: 'all', grouped: true, limit: LINKS_SHOWN, summary: true } as const;
  const linksRead = Promise.all([
    listMarkets({ ...linkFilter, linkedFrom: found.id }),
    listMarkets({ ...linkFilter, linksTo: found.id }),
    listCommentFeed({ linksTo: found.id, limit: LINKS_SHOWN }),
  ]);
  const [
    problem,
    viewer,
    fills,
    statements,
    positions,
    following,
    comments,
    thread,
    [outgoing, incoming, mentionedIn, related],
    passed,
    mine,
  ] = await Promise.all([
    problemRead,
    viewerRead,
    problemRead.then(async (p) =>
      Object.fromEntries(
        await Promise.all(p.markets.map(async (m) => [m.id, toWire(await allOrders(m.id)) as FillJson[]] as const)),
      ),
    ),
    // The Lean statement of each challenge the markets are on: usually one.
    problemRead.then((p) => highlightedStatements(p.markets.map((m) => m.challenge.id))),
    Promise.all([problemRead, accountRead.then((a) => (a ? accountPositions(a.id) : []))]).then(([p, held]) => {
      const ids = new Set(p.markets.map((m) => m.id));
      return held.filter((h) => ids.has(h.marketId));
    }),
    accountRead.then((a) => (a ? isFollowing(a.id, found.id) : false)),
    accountRead.then((a) =>
      listComments(found.id, { limit: COMMENT_PAGE, sort: 'relevant', viewerAccountId: a?.id ?? null }),
    ),
    // A linked comment, if it is on this problem: anything else is ignored.
    accountRead.then((a) => (linkedId && UUID.test(linkedId) ? commentThread(linkedId, a?.id ?? null) : null)),
    // Related problems as cards: what it links to, then what links to it, each once.
    linksRead.then(async ([out, inc, feed]) => {
      const seen = new Set<string>([found.id]);
      const rows = [...out.items, ...inc.items].filter(
        (m) => !seen.has(m.problem.id) && (seen.add(m.problem.id), true),
      );
      return [out, inc, feed, await cardsFor(rows)] as const;
    }),
    // Solved (#78): the first proof that passed on one of its markets' challenge and verifier. Newest first.
    viewerRead.then((v) => listSubmissions({ problemId: found.id, status: 'passed', limit: 100 }, readerOf(v))),
    // The viewer's own submissions on it (#78), for the list under their positions.
    viewerRead.then((v) =>
      v?.account
        ? listSubmissions({ problemId: found.id, accountId: v.account.id, limit: MY_SUBMISSIONS_SHOWN }, readerOf(v))
        : null,
    ),
  ]);
  const account = viewer?.account ?? null;
  const dailyBonus = await bonusRead;
  const linked = thread && thread.problemId === problem.id ? thread : null;
  const proof = passed.items.at(-1) ?? null;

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
      dailyBonus: dailyBonus && (toWire(dailyBonus) as DailyBonusStatusJson),
    },
  };

  return <ProblemLive initial={initial} />;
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
