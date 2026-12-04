'use client';

import { BadgeCheck, CircleCheck } from 'lucide-react';
import Link from 'next/link';
import { verifierShortName, type CardVerifier } from '@/lib/cards';
import { verifierPath } from '@/lib/paths';
import { toolLabel } from '@/lib/verifier-versions';
import { cn, HoverPopover, Tip } from '@/components/ui';

/** What the tick means: hovering it says so (issue #77). */
export const OFFICIAL_TITLE = 'Official verifier: checked and maintained by qedmarket.';

/**
 * A market's verifier, short ("Lean 4"), with a tick when it is the official
 * one; hovering (or tapping) shows the verifier card: its full name, what it
 * checks with (its versions, issue #79), the commit and folder it is pinned to, who publishes it, and a link to its page
 * (issue #77).
 */
export function VerifierMark({ verifier, className }: { verifier: CardVerifier; className?: string }) {
  // Shrinks first in a card's line, a long name cut with an ellipsis; the full name is in the hover card (#78).
  return (
    <span className={cn('min-w-0', className)}>
      <HoverPopover
        align="center"
        triggerClassName="relative z-10 inline-flex max-w-full min-w-0 items-center gap-1 whitespace-nowrap hover:text-ink"
        trigger={
          <>
            <span className="min-w-0 truncate">{verifierShortName(verifier.name)}</span>
            {/* What the tick means shows at once on hover (#78), not after a title's delay. A third-party verifier
                has no mark on the card (#78): its hover card says so. */}
            {verifier.official && <OfficialVerifierTick focusable={false} />}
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
      <span tabIndex={focusable ? 0 : undefined} className="inline-flex shrink-0">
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
export function VerifierCardBody({
  verifier,
  action,
  compact = false,
}: {
  verifier: CardVerifier;
  action?: React.ReactNode;
  /** Smaller type and less air, for the strip on a problem's page. */
  compact?: boolean;
}) {
  return (
    <div className={cn('font-sans', compact ? 'min-w-48 text-xs' : 'min-w-56 text-[13px]')}>
      <div className={cn('flex items-center gap-1.5 font-serif text-ink', compact ? 'text-sm' : 'text-[15px]')}>
        {verifierShortName(verifier.name)}
        {verifier.official && <OfficialVerifierTick focusable={false} />}
      </div>
      {verifier.official && Object.keys(verifier.versions).length > 0 && (
        <Tip content="What it checks with, at the commit it is pinned to">
          <div className="mt-1 w-fit font-mono text-xs text-subtle">
            {Object.entries(verifier.versions)
              .map(([tool, version]) => `${toolLabel(tool)} ${version}`)
              .join(' · ')}
          </div>
        </Tip>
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
export function VerifierCard({ verifier, compact }: { verifier: CardVerifier; compact?: boolean }) {
  return (
    <Link href={verifierPath(verifier.slug)} className="block no-underline">
      <VerifierCardBody verifier={verifier} compact={compact} action={<span className="text-accent">details ›</span>} />
    </Link>
  );
}
