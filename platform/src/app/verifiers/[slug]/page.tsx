import type { Metadata } from 'next';
import { BadgeCheck } from 'lucide-react';
import { notFound } from 'next/navigation';
import { KeyValue, Panel } from '@/components/ui';
import { verifierShortName } from '@/lib/cards';
import { toolLabel } from '@/lib/verifier-versions';
import { day } from '@/lib/format';
import { findVerifier, presentVerifierDetail } from '@/server/views';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const v = await findVerifier(decodeURIComponent((await params).slug));
  return v ? { title: `${v.name} · qedmarket` } : {};
}

/**
 * A verifier's page (issue #77, the verifier card's "details"): what it
 * checks, whether it is the official one, and everything it is pinned to;
 * what `GET /api/v1/verifiers/{id}` returns.
 */
export default async function VerifierPage({ params }: Props) {
  const found = await findVerifier(decodeURIComponent((await params).slug));
  if (!found) notFound();
  const v = await presentVerifierDetail(found);
  const official = v.official;
  const tree = `${v.locator.git.repoUrl}/tree/${v.locator.git.commit}/${v.locator.folder}`;
  return (
    <main className="mx-auto max-w-[760px]">
      <h1 className="mt-2 mb-1 flex items-center gap-2 text-[30px] leading-tight font-normal max-sm:text-2xl">
        {verifierShortName(v.name)}
        {official && <BadgeCheck aria-label="official" strokeWidth={1.5} className="size-6 text-accent" />}
      </h1>
      <p className="font-mono text-[13px] text-muted">
        {v.name} · {official ? 'official, by qedmarket' : 'third-party'} · {v.state}
        {v.stateReason && `: ${v.stateReason}`}
      </p>
      {v.description && <p className="mt-4 text-[15px] leading-[1.6]">{v.description}</p>}
      <Panel className="mt-6">
        {/*
          What it checks with at its commit, as declared when it was registered (issue #79). A third
          party's are its own word, and said so: only the official look is the platform's (#95's review).
        */}
        {Object.entries(v.versions).map(([tool, version]) => (
          <KeyValue key={tool} label={toolLabel(tool)} className="py-0.5">
            <span className="text-right">
              <span className="font-mono">{version}</span>
              {!official && <span className="ml-2 font-sans text-xs text-muted">declared by its author</span>}
            </span>
          </KeyValue>
        ))}
        <KeyValue label="Repository" className="py-0.5">
          <a
            href={tree}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-right text-accent underline"
          >
            {v.locator.git.repoUrl}
          </a>
        </KeyValue>
        <KeyValue label="Commit" className="py-0.5">
          <span className="font-mono break-all text-right">{v.locator.git.commit}</span>
        </KeyValue>
        <KeyValue label="Content sha256" className="py-0.5">
          <span className="font-mono break-all text-right">{v.locator.git.sha256}</span>
        </KeyValue>
        <KeyValue label="Folder" className="py-0.5">
          <span className="font-mono">{v.locator.folder}</span>
        </KeyValue>
        <KeyValue label="Image" className="py-0.5">
          <span className="font-mono break-all text-right">{v.locator.image}</span>
        </KeyValue>
        <KeyValue label="Added" className="py-0.5">
          <span>{day(v.createdAt)}</span>
        </KeyValue>
      </Panel>
      <p className="mt-4 font-sans text-[13px]">
        <a href={`/api/v1/verifiers/${v.id}`} className="text-accent underline">
          As JSON
        </a>
      </p>
    </main>
  );
}
