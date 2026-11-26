'use client';

import { CommentEntryList, MarketTitleList } from '@/components/LinkLists';
import type { CommentEntryJson, MarketJson } from '@/components/market-types';
import { SectionHeading } from '@/components/ui';

/** What the problem page shows of the links between problems (issue #18, `server/links.ts`). */
export interface LinksJson {
  /** One market per problem that this problem's challenges' descriptions link to. */
  outgoing: MarketJson[];
  /** One market per problem with a challenge whose description links to this one. */
  incoming: MarketJson[];
  /** Comments on other problems that link to this one, newest first. */
  mentionedIn: CommentEntryJson[];
}

/**
 * How this problem relates to others: what its challenges' descriptions link
 * to, which problems' challenges link to it, and where else it is discussed. Shown only when there
 * is any. A link says nothing more than that: the platform doesn't judge how
 * statements relate (vision.md). Agents read the same from
 * `GET /markets?linkedFrom=`, `?linksTo=` and `GET /comments?linksTo=`.
 */
export function Links({ links }: { links: LinksJson }) {
  const { outgoing, incoming, mentionedIn } = links;
  if (outgoing.length + incoming.length + mentionedIn.length === 0) return null;
  return (
    <section aria-labelledby="links" className="mx-auto mt-8 max-w-[480px]">
      <SectionHeading as="h2" id="links" className="mb-1">
        Links
      </SectionHeading>
      {outgoing.length > 0 && (
        <>
          <Subheading>Its description links to</Subheading>
          <MarketTitleList markets={outgoing} />
        </>
      )}
      {incoming.length > 0 && (
        <>
          <Subheading>Linked from the descriptions of</Subheading>
          <MarketTitleList markets={incoming} />
        </>
      )}
      {mentionedIn.length > 0 && (
        <>
          <Subheading>Mentioned in discussions of</Subheading>
          <CommentEntryList comments={mentionedIn} />
        </>
      )}
    </section>
  );
}

function Subheading({ children }: { children: React.ReactNode }) {
  return <h3 className="mt-4 mb-1 font-sans text-xs text-muted">{children}</h3>;
}
