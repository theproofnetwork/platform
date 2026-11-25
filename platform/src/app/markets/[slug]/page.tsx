import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { CommentEntryJson, FillJson, MarketJson, PositionJson } from '@/components/market-types';
import { toWire } from '@/server/api/http';
import { COMMENT_PAGE } from '@/lib/comment-limits';
import { viewerFromHeaders } from '@/server/auth';
import { challengeStatement } from '@/server/challenge-source';
import { listCommentFeed, listComments } from '@/server/comments';
import { day } from '@/lib/format';
import { accountPositions, findChallenge, findMarket, isFollowing, listMarkets, marketOrders } from '@/server/views';
import type { CommentListJson } from './Comments';
import { MarketLive, type Initial } from './MarketLive';

export const dynamic = 'force-dynamic';

/** At most this many due dates of one question are listed; the newest markets win. */
const DUE_DATES_SHOWN = 50;
/** At most this many of each kind of link; the rest are in the API. */
const LINKS_SHOWN = 20;

type Params = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const market = await findMarket(decodeURIComponent((await params).slug));
  return market ? { title: `${market.challenge.title} solved by ${day(market.dueAt)}? · proofexchange` } : {};
}

/**
 * A market's page. The first render reads what the public API would return
 * (in its wire form); from then on `MarketLive` polls `/api/v1` itself.
 */
export default async function MarketPage({ params }: Params) {
  const market = await findMarket(decodeURIComponent((await params).slug));
  if (!market) notFound();

  const fills = await allOrders(market.id);

  const account = (await viewerFromHeaders(await headers()))?.account ?? null;
  const positions = account ? (await accountPositions(account.id)).filter((p) => p.marketId === market.id) : [];
  const following = account ? await isFollowing(account.id, market.id) : false;
  const comments = await listComments(market.id, { limit: COMMENT_PAGE, viewerAccountId: account?.id ?? null });
  const challenge = await findChallenge(market.challenge.id);
  const statement = challenge ? await challengeStatement(challenge) : null;
  // The same question with other due dates: one challenge and verifier, any status.
  const { items: siblings } = await listMarkets({
    challenge: market.challenge.id,
    verifier: market.verifier.id,
    status: 'all',
    limit: DUE_DATES_SHOWN,
    summary: true,
  });
  // How the challenge links to others (`server/links.ts`): one market per question.
  const related = { status: 'all', grouped: true, limit: LINKS_SHOWN, summary: true } as const;
  const [outgoing, incoming, mentionedIn] = await Promise.all([
    listMarkets({ ...related, linkedFrom: market.challenge.id }),
    listMarkets({ ...related, linksTo: market.challenge.id }),
    listCommentFeed({ linksTo: market.challenge.id, limit: LINKS_SHOWN }),
  ]);
  // Their trades, for one chart with a line per due date.
  const siblingFills: Record<string, FillJson[]> = {};
  if (siblings.length > 1)
    for (const s of siblings) if (s.id !== market.id) siblingFills[s.id] = toWire(await allOrders(s.id)) as FillJson[];

  const initial: Initial = {
    market: toWire(market) as MarketJson,
    fills: toWire(fills) as FillJson[],
    siblings: toWire(siblings) as MarketJson[],
    siblingFills,
    comments: toWire(comments) as CommentListJson,
    statement,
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
    },
  };

  return (
    <main>
      <MarketLive initial={initial} />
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
