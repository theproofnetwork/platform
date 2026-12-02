import { Suspense } from 'react';
import { MarketsSkeleton } from '@/components/Skeleton';
import { cookies } from 'next/headers';
import { MarketsView, ONBOARDING_COOKIE } from './markets-view';

export const dynamic = 'force-dynamic';

/**
 * The home page (#76, #78, #171): what qedmarket is, how it works in four steps, then every market, searched,
 * filtered and sorted, with the viewer's positions and the problems they follow first.
 */
export default async function Dashboard({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  // The frame shows at once and the markets stream in when read (#289). Keyed by the query, so a new search shows
  // the placeholder again rather than the old results.
  return (
    <Suspense
      key={JSON.stringify(sp)}
      fallback={<MarketsSkeleton intro={(await cookies()).get(ONBOARDING_COOKIE)?.value !== '0'} />}
    >
      <MarketsView searchParams={Promise.resolve(sp)} mode="dashboard" />
    </Suspense>
  );
}
