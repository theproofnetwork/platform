'use client';

import { BadgeCheck, CircleCheck } from 'lucide-react';
import Link from 'next/link';
import { verifierShortName, type CardVerifier } from '@/lib/cards';
import { verifierPath } from '@/lib/paths';
import { toolLabel } from '@/lib/verifier-versions';
import { cn, HoverPopover, Tip } from '@/components/ui';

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
            {/* What the tick or "third-party" means shows at once on hover (#78), not after a title's delay. */}
            {verifier.official ? (
              <OfficialVerifierTick focusable={false} />
            ) : (
              // Said in the mark itself, not only on hover: a name can't pass for official beside one that is.
              <Tip content="Not maintained by qedmarket: read its source">
                <span className="text-[11px] text-muted">third-party</span>
              </Tip>
            )}
          </>
        }
      >
        <VerifierCard verifier={verifier} />
      </HoverPopover>
    </span>
  );
}

/**
 * The official tick, with what it means shown at once on hover or focus (#78: "the checkmark should get the same
 * hover as the others"), wherever a verifier's tick appears outside its mark: the card, the verifier's page.
 */
export function OfficialVerifierTick({
  focusable = true,
  className,
}: {
  /** False inside a link or a button, which the keyboard reaches already: no focus stop within another. */
  focusable?: boolean;
  className?: string;
}) {
  return (
    <Tip content={OFFICIAL_TITLE}>
      <span tabIndex={focusable ? 0 : undefined} className="inline-flex">
        <CircleCheck
          aria-label="official verifier"
          strokeWidth={1.75}
          className={cn('size-4 text-accent', className)}
        />
      </span>
    </Tip>
  );
}

/**
 * What the verifier card says: its short name and tick, what it checks with, the folder and commit it is pinned to,
 * and who publishes it, with `action` at the right of the last line. Not a link itself: the hover card wraps it in
 * one, and the Open-market page's choice of verifier in a radio button (#78).
 */
export function VerifierCardBody({ verifier, action }: { verifier: CardVerifier; action?: React.ReactNode }) {
  return (
    <div className="min-w-56 font-sans text-[13px]">
      <div className="flex items-center gap-1.5 font-serif text-[15px] text-ink">
        {verifierShortName(verifier.name)}
        {verifier.official && <OfficialVerifierTick focusable={false} />}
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
          <Tip content="Checked and maintained by qedmarket">
            <span className="inline-flex items-center gap-1">
              by qedmarket <BadgeCheck aria-hidden="true" strokeWidth={1.5} className="size-3.5 text-accent" />
            </span>
          </Tip>
        ) : (
          <Tip content="Not maintained by qedmarket: read its source">
            <span>third-party</span>
          </Tip>
        )}
        {action}
      </div>
    </div>
  );
}

/** The verifier card: the box the mark opens, and the one on a problem's page. A link to the verifier's page. */
export function VerifierCard({ verifier }: { verifier: CardVerifier }) {
  return (
    <Link href={verifierPath(verifier.slug)} className="block no-underline">
      <VerifierCardBody verifier={verifier} action={<span className="text-accent">details ›</span>} />
    </Link>
  );
}
