import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { SourceBrowser } from '@/components/SourceBrowser';
import { problemPath } from '@/lib/paths';
import { loadPicked, pickedPath } from '@/server/source-page';
import { findChallengeRow, problemOfChallenge, sourceListing } from '@/server/sources';

export const dynamic = 'force-dynamic';

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const row = await findChallengeRow((await params).id.toLowerCase());
  return row ? { title: `Files of ${row.title} · qedmarket` } : {};
}

/**
 * A challenge's files (#148), from qedmarket's own copy of its repository at the pinned commit: what every run
 * checks against, readable when the original on GitHub is gone. `GET /api/v1/challenges/{id}/source` is the same.
 */
export default async function ChallengeSourcePage({ params, searchParams }: Props) {
  const row = await findChallengeRow((await params).id.toLowerCase());
  if (!row) notFound();
  const listing = await sourceListing({ of: 'challenge', row });
  const picked = await loadPicked(row.sourcesSha256, listing, pickedPath(await searchParams));
  const problem = await problemOfChallenge(row.id);
  return (
    <SourceBrowser
      listing={listing}
      picked={picked}
      title={<>Files of the challenge {row.title}</>}
      back={
        problem ? (
          <Link href={problemPath(problem)} className="hover:underline">
            ← {problem.title}
          </Link>
        ) : (
          'A challenge'
        )
      }
    />
  );
}
