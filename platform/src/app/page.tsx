import { MarketsView } from './markets-view';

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
  // The page sends what needs no database at once and streams the rest in, part by part (#289).
  return <MarketsView searchParams={Promise.resolve(sp)} mode="dashboard" />;
}
