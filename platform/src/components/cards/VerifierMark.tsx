'use client';

import { BadgeCheck, CircleCheck } from 'lucide-react';
import Link from 'next/link';
import { verifierShortName, type CardVerifier } from '@/lib/cards';
import { verifierPath } from '@/lib/paths';
import { toolLabel } from '@/lib/verifier-versions';
import { HoverPopover } from '@/components/ui';

/** What the tick means: hovering it says so (issue #77). */
export const OFFICIAL_TITLE =
  'Official verifier: checked and maintained by qedmarket. Others are third-party: read their source.';

/**
 * A market's verifier, short ("Lean 4"), with a tick when it is the official
 * one; hovering (or tapping) shows the verifier card: its full name, what it
 * checks with (its versions, issue #79), the commit and folder it is pinned to, who publishes it, and a link to its page
 * (issue #77).
 */
export function VerifierMark({ verifier, className }: { verifier: CardVerifier; className?: string }) {
  return (
    <span className={className}>
      <HoverPopover
        align="center"
        triggerClassName="relative z-10 inline-flex items-center gap-1 whitespace-nowrap hover:text-ink"
        trigger={
          <>
            {verifierShortName(verifier.name)}
            {verifier.official ? (
              <span title={OFFICIAL_TITLE} className="inline-flex">
                <CircleCheck aria-label="official verifier" strokeWidth={1.75} className="size-4 text-accent" />
              </span>
            ) : (
              // Said in the mark itself, not only on hover: a name can't pass for official beside one that is.
              <span className="text-[11px] text-muted" title="Not maintained by qedmarket: read its source">
                third-party
              </span>
            )}
          </>
        }
      >
        <VerifierCard verifier={verifier} />
      </HoverPopover>
    </span>
  );
}

/** The verifier card: the box the mark opens, and the one on a problem's page. */
export function VerifierCard({ verifier }: { verifier: CardVerifier }) {
  return (
    <Link href={verifierPath(verifier.slug)} className="block min-w-56 font-sans text-[13px] no-underline">
      <div className="flex items-center gap-1.5 font-serif text-[15px] text-ink">
        {verifierShortName(verifier.name)}
        {verifier.official && (
          <span title={OFFICIAL_TITLE} className="inline-flex">
            <CircleCheck aria-label="official verifier" strokeWidth={1.75} className="size-4 text-accent" />
          </span>
        )}
      </div>
      {verifier.official && Object.keys(verifier.versions).length > 0 && (
        <div className="mt-1 font-mono text-xs text-subtle" title="What it checks with, at the commit it is pinned to">
          {Object.entries(verifier.versions)
            .map(([tool, version]) => `${toolLabel(tool)} ${version}`)
            .join(' · ')}
        </div>
      )}
      <div className="mt-1 font-mono text-xs text-muted">
        {verifier.folder} · {verifier.commit.slice(0, 7)}
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-4 text-xs text-muted">
        {verifier.official ? (
          <span className="inline-flex items-center gap-1" title="Checked and maintained by qedmarket">
            by qedmarket <BadgeCheck aria-hidden="true" strokeWidth={1.5} className="size-3.5 text-accent" />
          </span>
        ) : (
          <span title="Not maintained by qedmarket: read its source">third-party</span>
        )}
        <span className="text-accent">details ›</span>
      </div>
    </Link>
  );
}
