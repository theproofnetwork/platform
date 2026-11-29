import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { FileExplorer } from '@/components/FileExplorer';
import { Panel } from '@/components/ui';
import { submissionPath } from '@/lib/paths';
import { explorerPath, submissionSourcePath } from '@/lib/source-view';
import { viewerFromHeaders } from '@/server/auth';
import { explore } from '@/server/explorer';
import { findSubmissionRow } from '@/server/sources';
import { findSubmission, readerOf } from '@/server/views';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ id: string; path?: string[] }> };

export const metadata: Metadata = { title: 'Source of a proof · qedmarket' };

/**
 * The file explorer of a submission's repository (#148): the platform's saved copy, what the verifier checked.
 * Shown to everyone once it passed; before, only to its submitter and admins. `GET /api/v1/submissions/{id}/source`
 * is the same.
 */
export default async function SubmissionSourcePage({ params }: Props) {
  const { id: raw, path: segments } = await params;
  const id = raw.toLowerCase();
  const path = explorerPath(segments);
  if (path === null) notFound();
  const viewer = await viewerFromHeaders(await headers());
  const row = await findSubmissionRow(id, viewer && { accountId: viewer.account.id, admin: viewer.isAdmin });
  if (!row) notFound();
  const view = await findSubmission(id, readerOf(viewer));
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
  const explored = await explore({ of: 'submission', row }, path);
  if (!explored) notFound();
  return <FileExplorer view={explored} href={(p) => submissionSourcePath(id, p)} back={back} />;
}
