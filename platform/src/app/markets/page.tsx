import { MarketsView } from '../markets-view';

export const dynamic = 'force-dynamic';

/** Every market (#76, "Markets" in the header): searched as it is typed, filtered by status and tag, sorted. */
export default function MarketsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <MarketsView searchParams={searchParams} mode="markets" />;
}
