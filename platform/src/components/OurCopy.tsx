import type { ComponentProps, ReactNode } from 'react';
import { cn, ExternalLink, Fine } from '@/components/ui';
import { day } from '@/lib/format';

/**
 * What a page says about the repositories it links to (#148). Verification never reads GitHub: a fetch node copies
 * the repository at its pinned commit into a git bundle when the challenge is created or the proof submitted, and
 * every run uses that copy. The links go to the original on GitHub, which its owner can change, delete or make
 * private at any time; a commit id can't change what the commit contains, but the repository can disappear.
 */

/** What every link to GitHub means, in one sentence. */
export const ORIGINAL_MEANS =
  '“Original source” links go to the repository on GitHub, which may have changed or been deleted since: a commit id can’t change what the commit contains, but the repository can be deleted or made private.';

/** A link's hint: what it opens. */
export const ORIGINAL_HINT = 'The original on GitHub. It may have changed or been deleted since.';

/** The copy a challenge or a submission was taken as (`snapshot` on the wire). */
export interface CopyJson {
  commit: string;
  sha256: string;
  bundleSha256: string;
}

/**
 * A link to the original on GitHub, said so and set second: "original source ↗", muted. The main link to a source
 * is always qedmarket's saved copy.
 */
export function OriginalLink({
  href,
  children = 'original source',
  className,
  ...props
}: Omit<ComponentProps<'a'>, 'href' | 'children'> & { href: string; children?: ReactNode }) {
  return (
    <ExternalLink href={href} title={ORIGINAL_HINT} className={cn('text-muted hover:text-ink', className)} {...props}>
      {children} ↗
    </ExternalLink>
  );
}

/**
 * Which copy verification uses, under the rows about a repository: the commit, when it was taken and the bundle's
 * hash; or that it is being taken; or that there is none (from before copies were kept). Then what the GitHub links
 * mean.
 */
export function CopyNote({
  of,
  commit,
  snapshot,
  takenAt,
  copying = false,
  className,
}: {
  /** What the repository belongs to, for the sentence: the copy was taken when the challenge was created or the proof submitted. */
  of: 'challenge' | 'submission';
  commit: string;
  snapshot: CopyJson | null;
  /** When the copy was taken: when the challenge was created or the proof submitted. */
  takenAt: string;
  /** The copy is being taken now (a submission that is `snapshotting`). */
  copying?: boolean;
  className?: string;
}) {
  const sha = <span className="font-mono">{commit.slice(0, 7)}</span>;
  const when = of === 'challenge' ? 'when the challenge was created' : 'when the proof was submitted';
  return (
    <Fine className={cn('leading-relaxed', className)}>
      {snapshot ? (
        <>
          Verification uses qedmarket’s own copy of this repository at commit {sha}, taken on {day(takenAt)} {when}{' '}
          (bundle sha256 <span className="font-mono break-all">{snapshot.bundleSha256}</span>).{' '}
        </>
      ) : copying ? (
        <>qedmarket is taking its own copy of this repository at commit {sha}; verification will use that copy. </>
      ) : (
        <>
          qedmarket kept no copy of this repository at commit {sha}: the {of} is from before copies were kept.{' '}
        </>
      )}
      {ORIGINAL_MEANS}
    </Fine>
  );
}
