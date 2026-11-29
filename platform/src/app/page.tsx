import { redirect } from 'next/navigation';
import { queryString } from '@/lib/paths';
import { MarketsView } from './markets-view';

export const dynamic = 'force-dynamic';

/** What the markets page takes: an old link to the home page's list with one of these goes there. */
const LIST_PARAMS = ['q', 'status', 'sort', 'list', 'cursor'];

/**
 * The dashboard (#76, #78): what qedmarket is, how it works in four steps, and the viewer's positions, the problems
 * they follow and the trending ones. Every market, searched and filtered, is on `/markets`.
 */
export default async function Dashboard({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  if (LIST_PARAMS.some((k) => sp[k] !== undefined)) redirect(`/markets${queryString(sp)}`);
  return <MarketsView searchParams={Promise.resolve(sp)} mode="dashboard" />;
}
