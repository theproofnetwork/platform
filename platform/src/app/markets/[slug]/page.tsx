import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { FillJson, MarketJson, PositionJson } from '@/components/market-types';
import { toWire } from '@/server/api/http';
import { COMMENT_PAGE } from '@/lib/comment-limits';
import { viewerFromHeaders } from '@/server/auth';
import { challengeStatement } from '@/server/challenge-source';
import { listComments } from '@/server/comments';
import { accountPositions, findChallenge, findMarket, isFollowing, marketOrders } from '@/server/views';
import type { CommentListJson } from './Comments';
import { MarketLive, type Initial } from './MarketLive';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const market = await findMarket(decodeURIComponent((await params).slug));
  return market ? { title: `${market.challenge.title} · proofexchange` } : {};
}

/**
 * A market's page. The first render reads what the public API would return
 * (in its wire form); from then on `MarketLive` polls `/api/v1` itself.
 */
export default async function MarketPage({ params }: Params) {
  const market = await findMarket(decodeURIComponent((await params).slug));
  if (!market) notFound();

  const fills: unknown[] = [];
  let after: string | undefined;
  do {
    const page = await marketOrders(market.id, { after, limit: 500 });
    fills.push(...page.items);
    after = page.nextCursor ?? undefined;
  } while (after);

  const account = (await viewerFromHeaders(await headers()))?.account ?? null;
  const positions = account ? (await accountPositions(account.id)).filter((p) => p.marketId === market.id) : [];
  const following = account ? await isFollowing(account.id, market.id) : false;
  const comments = await listComments(market.id, { limit: COMMENT_PAGE, viewerAccountId: account?.id ?? null });
  const challenge = await findChallenge(market.challenge.id);
  const statement = challenge ? await challengeStatement(challenge) : null;

  const initial: Initial = {
    market: toWire(market) as MarketJson,
    fills: toWire(fills) as FillJson[],
    comments: toWire(comments) as CommentListJson,
    statement,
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
