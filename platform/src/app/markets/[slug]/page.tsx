import { notFound, redirect } from 'next/navigation';
import { problemPath } from '@/lib/links';
import { findMarket } from '@/server/views';

export const dynamic = 'force-dynamic';

/**
 * A market has no page of its own: it is shown on its problem's page, picked
 * in the trade box. Old links to `/markets/<slug>` land there.
 */
export default async function MarketPage({ params }: { params: Promise<{ slug: string }> }) {
  const market = await findMarket(decodeURIComponent((await params).slug));
  if (!market) notFound();
  redirect(problemPath(market.problem.slug, market.slug));
}
