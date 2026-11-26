import { notFound, redirect } from 'next/navigation';
import { problemPath, queryString } from '@/lib/paths';
import { findProblem } from '@/server/views';

export const dynamic = 'force-dynamic';

type Props = {
  params: Promise<{ ref: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * A problem's short links (issue #38): `/p/<number>` (also `/p/P123`) and
 * `/p/<slug>`, the one to share, open its page at `/problems/<number>`, with
 * any query. A slug never looks like a number, so neither can be read two ways.
 */
export default async function ShortLink({ params, searchParams }: Props) {
  let ref: string;
  try {
    ref = decodeURIComponent((await params).ref);
  } catch {
    notFound();
  }
  const problem = await findProblem(ref);
  if (!problem) notFound();
  redirect(problemPath(problem) + queryString(await searchParams));
}
