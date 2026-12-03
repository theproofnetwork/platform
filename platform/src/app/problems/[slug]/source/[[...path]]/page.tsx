import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { FileExplorer } from '@/components/FileExplorer';
import { problemPath } from '@/lib/paths';
import { explorerPath, problemSourcePath } from '@/lib/source-view';
import { explore } from '@/server/explorer';
import { problemChallenges } from '@/server/sources';
import { findProblem } from '@/server/views';
import { TitleText } from '@/components/TitleText';

export const dynamic = 'force-dynamic';

type Props = {
  params: Promise<{ slug: string; path?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

async function find(slug: string) {
  try {
    return await findProblem(decodeURIComponent(slug));
  } catch {
    return null;
  }
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const problem = await find((await params).slug);
  return problem ? { title: `Source · P${problem.number} · qedmarket` } : {};
}

/**
 * The file explorer of a problem's challenge (#148): the platform's saved copy of its repository at the pinned
 * commit, as a plain directory index. `?challenge=<id>` picks one when the problem's markets are on several.
 * `GET /api/v1/challenges/{id}/source` is the same.
 */
export default async function ProblemSourcePage({ params, searchParams }: Props) {
  const { slug, path: segments } = await params;
  const problem = await find(slug);
  if (!problem) notFound();
  const path = explorerPath(segments);
  if (path === null) notFound();
  const challenges = await problemChallenges(problem.id);
  const asked = (await searchParams).challenge;
  const challenge = typeof asked === 'string' ? challenges.find((c) => c.id === asked) : challenges[0];
  if (!challenge) notFound();
  const view = await explore({ of: 'challenge', row: challenge }, path);
  if (!view) notFound();
  const several = challenges.length > 1;
  return (
    <FileExplorer
      view={view}
      href={(p) => problemSourcePath(problem, p, several ? challenge.id : undefined)}
      back={
        <Link href={problemPath(problem)} className="hover:underline">
          ← <TitleText title={problem.title} />
          {several && ` · ${challenge.title}`}
        </Link>
      }
    />
  );
}
