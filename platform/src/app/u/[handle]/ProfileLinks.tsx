import { cn, ExternalLink } from '@/components/ui';
import { LINK_SITES, profileLinkText, type LinkKind } from '@/lib/profile-links';

/** What the profile gets of a link (`server/profile-links.ts`). */
export interface ShownLink {
  kind: LinkKind;
  value: string;
  url: string;
  verifiedAt: Date | string | null;
}

/** The text a link's title and the row's hint use for one that nobody has checked. */
export const NOT_VERIFIED = 'not verified';

/**
 * A profile's links to other sites (#371): a row of small links under the name, each opened in a new tab and marked
 * for search engines as a link someone else wrote (`nofollow ugc`). Nothing at all when the person has none. They
 * are the person's word: every link says "not verified" in its tooltip, and the row says it once in print, until a
 * link has a `verifiedAt`.
 */
export function ProfileLinks({ links, className }: { links: ShownLink[]; className?: string }) {
  if (links.length === 0) return null;
  const someUnverified = links.some((l) => !l.verifiedAt);
  return (
    <ul
      aria-label="Links the person added"
      data-profile-links
      className={cn(
        'mt-2 flex flex-wrap items-baseline justify-center gap-x-4 gap-y-1 font-sans text-[13px]',
        className,
      )}
    >
      {links.map((l) => {
        const label = LINK_SITES[l.kind].label;
        const text = profileLinkText(l.kind, l.value);
        return (
          <li key={l.kind}>
            <ExternalLink
              href={l.url}
              rel="nofollow ugc noopener noreferrer"
              title={`${label}: ${text} (${l.verifiedAt ? 'verified' : NOT_VERIFIED})`}
              className="text-ink hover:no-underline"
            >
              {label}
              <span className="text-muted"> {text}</span>
            </ExternalLink>
          </li>
        );
      })}
      {someUnverified && (
        <li className="text-xs text-faint" title="The person entered these; qedmarket has not checked them.">
          {NOT_VERIFIED}
        </li>
      )}
    </ul>
  );
}
