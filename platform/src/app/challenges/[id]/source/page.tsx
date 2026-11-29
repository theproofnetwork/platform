import { notFound, redirect } from 'next/navigation';
import { problemSourcePath } from '@/lib/source-view';
import { findChallengeRow, problemChallenges, problemOfChallenge } from '@/server/sources';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ id: string }> };

/** A challenge's file explorer by its id (the API's `sources.page`): its problem's (#148). */
export default async function ChallengeSourceRedirect({ params }: Props) {
  const challenge = await findChallengeRow((await params).id.toLowerCase());
  const problem = challenge && (await problemOfChallenge(challenge.id));
  if (!challenge || !problem) notFound();
  const several = (await problemChallenges(problem.id)).length > 1;
  redirect(problemSourcePath(problem, '', several ? challenge.id : undefined));
}
