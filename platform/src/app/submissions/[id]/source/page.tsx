import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Panel } from '@/components/ui';
import { SourceBrowser } from '@/components/SourceBrowser';
import { submissionPath } from '@/lib/paths';
import { viewerFromHeaders } from '@/server/auth';
import { loadPicked, pickedPath } from '@/server/source-page';
import { findSubmissionRow, sourceListing } from '@/server/sources';
import { findSubmission } from '@/server/views';

export const dynamic = 'force-dynamic';

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export const metadata: Metadata = { title: 'Files of a proof · qedmarket' };

/**
 * A submission's files (#148), from qedmarket's own copy of its repository: what the verifier checked. Shown to
 * everyone once it passed; before, only to its submitter and admins. `GET /api/v1/submissions/{id}/source` is the
 * same.
 */
export default async function SubmissionSourcePage({ params, searchParams }: Props) {
  const id = (await params).id.toLowerCase();
  const viewer = await viewerFromHeaders(await headers());
  const row = await findSubmissionRow(id, viewer && { accountId: viewer.account.id, admin: viewer.isAdmin });
  if (!row) notFound();
  const view = await findSubmission(id);
  const back = (
    <Link href={submissionPath(id)} className="hover:underline">
      ← the submission{view ? ` by @${view.submitter}` : ''}
    </Link>
  );
  if (row === 'hidden') {
    return (
      <main className="mx-auto max-w-[560px]">
        <div className="mt-1 font-mono text-[13px] text-muted">{back}</div>
        <Panel className="mt-6">
          A proof’s files are shown to everyone once it passes. Until then only its submitter and admins can read them.
        </Panel>
      </main>
    );
  }
  const listing = await sourceListing({ of: 'submission', row });
  const picked = await loadPicked(row.sourcesSha256, listing, pickedPath(await searchParams));
  return (
    <SourceBrowser
      listing={listing}
      picked={picked}
      title={<>Files of the proof{view ? ` by @${view.submitter}` : ''}</>}
      back={back}
    />
  );
}
