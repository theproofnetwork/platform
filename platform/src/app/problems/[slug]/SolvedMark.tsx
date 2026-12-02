'use client';

import { BadgeCheck } from 'lucide-react';
import Link from 'next/link';
import type { MarketJson } from '@/components/market-types';
import { OfficialVerifierTick } from '@/components/cards/VerifierMark';
import { ExactTime } from '@/components/ExactTime';
import { HoverPopover } from '@/components/ui';
import { day } from '@/lib/format';
import { userPath, verifierPath } from '@/lib/paths';
import { isExport, isPlainHttps, locatorName, repoName, type SubmissionJson } from '@/lib/submissions';

/**
 * A solved problem's mark beside its title (#78), in place of "Submit proof": "Proved", in the colour of YES.
 * Hovering (or tapping) it shows the proof that passed: who submitted it, when, which verifier checked it and
 * when, and links to its source, its submission page and every submission.
 */
export function SolvedMark({
  proof,
  verifier,
  submissions,
}: {
  proof: SubmissionJson;
  verifier: MarketJson['verifier'] | null;
  /** The problem's submissions page. */
  submissions: string;
}) {
  const git = isExport(proof.locator) ? null : proof.locator.git;
  // The proof file at its commit when the verifier says where it is, else the commit; an uploaded export
  // (issue #33) has its own page only, as its source is only its submitter's word.
  const source =
    proof.sourceUrl && isPlainHttps(proof.sourceUrl)
      ? proof.sourceUrl
      : git
        ? `${git.repoUrl}/commit/${git.commit}`
        : proof.url;
  return (
    <HoverPopover
      align="end"
      triggerClassName="inline-flex items-center gap-1.5 border border-up bg-card px-3 py-1.5 font-serif text-[15px] whitespace-nowrap text-up no-underline"
      trigger={
        <>
          <BadgeCheck aria-hidden="true" strokeWidth={1.75} className="size-[18px]" />
          Proved {day(proof.decidedAt ?? proof.createdAt)}
        </>
      }
      className="w-80 font-sans text-[13px]"
    >
      <p className="font-serif text-[15px] text-ink">Proof accepted</p>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-muted">By</dt>
        <dd>
          <Link href={userPath(proof.submitter)} className="hover:underline">
            @{proof.submitter}
          </Link>
        </dd>
        <dt className="text-muted">Submitted</dt>
        <dd>
          <ExactTime at={proof.createdAt}>{day(proof.createdAt)}</ExactTime>
        </dd>
        {proof.decidedAt && (
          <>
            <dt className="text-muted">Verified</dt>
            <dd>
              <ExactTime at={proof.decidedAt}>{day(proof.decidedAt)}</ExactTime>
            </dd>
          </>
        )}
        {verifier && (
          <>
            <dt className="text-muted">Checked by</dt>
            <dd className="inline-flex items-center gap-1">
              <Link href={verifierPath(verifier.slug)} className="hover:underline">
                {verifier.name}
              </Link>
              {verifier.official && <OfficialVerifierTick focusable={false} />}
            </dd>
          </>
        )}
        <dt className="text-muted">Source</dt>
        <dd className="min-w-0 truncate">
          {git ? (
            <a href={source} target="_blank" rel="noopener noreferrer" className="font-mono text-xs hover:underline">
              {repoName(git.repoUrl)}@{git.commit.slice(0, 7)} ↗
            </a>
          ) : (
            <Link href={source} className="font-mono text-xs hover:underline">
              {locatorName(proof.locator)}
            </Link>
          )}
        </dd>
      </dl>
      <div className="mt-3 flex justify-between gap-3 border-t border-rule-soft pt-2">
        <Link href={proof.url} className="text-accent hover:underline">
          The submission ›
        </Link>
        <Link href={submissions} className="text-muted hover:underline">
          All submissions
        </Link>
      </div>
    </HoverPopover>
  );
}
