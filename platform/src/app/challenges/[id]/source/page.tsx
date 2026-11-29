import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { SavedSource } from '@/components/SavedSource';
import { savedChallengeSource } from '@/server/challenge-source';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const saved = await savedChallengeSource((await params).id.toLowerCase());
  return saved ? { title: `Source of ${saved.title} · qedmarket` } : {};
}

/**
 * A challenge's saved source (#148): the module file the platform's copy kept at the pinned commit, what the
 * statement on the problem page comes from. Read-only, as plain text; GitHub's is only the original.
 */
export default async function ChallengeSourcePage({ params }: Props) {
  const saved = await savedChallengeSource((await params).id.toLowerCase());
  if (!saved) notFound();
  return <SavedSource saved={saved} />;
}
