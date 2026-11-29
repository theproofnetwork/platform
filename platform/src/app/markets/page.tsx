import { redirect } from 'next/navigation';
import { queryString } from '@/lib/paths';

export const dynamic = 'force-dynamic';

/** Every market is on the home page now, with the viewer's own first (#171): old links go there. */
export default async function MarketsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  redirect(`/${queryString(await searchParams)}`);
}
