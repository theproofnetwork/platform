import type { ReactNode } from 'react';
import Link from 'next/link';
import { OUTCOME } from '@/components/outcome';
import { Badge, RuledList, SectionHeading, Tip } from '@/components/ui';
import { money, shares } from '@/lib/format';
import { marketPath, problemPath, type ProblemRef } from '@/lib/paths';
import type { ProfileOpenPosition, ProfilePositionGroup, ProfileResolvedPosition } from '@/server/views';
import { TitleText } from '@/components/TitleText';

type Holding = Pick<ProfileOpenPosition, 'marketSlug' | 'marketLabel' | 'outcome' | 'sharesMicro'>;

/** "38 NO @ by 26 Nov 2027", as a comment shows a position, linking to its market. */
function Held({ problem, p }: { problem: ProblemRef; p: Holding }) {
  const outcome = p.outcome === 'yes' ? 'yes' : 'no';
  return (
    <Link href={marketPath(problem, p.marketSlug)} className="hover:underline">
      <span className="font-mono text-ink">{shares(p.sharesMicro, 2)}</span>{' '}
      <span className={OUTCOME[outcome].text}>{outcome.toUpperCase()}</span>{' '}
      <span className="whitespace-nowrap">@ {p.marketLabel}</span>
    </Link>
  );
}

/** One problem and the lines under it, one per holding. */
function Group<T extends Holding & { marketId: string }>({
  group,
  right,
}: {
  group: ProfilePositionGroup<T>;
  right: (p: T) => ReactNode;
}) {
  return (
    <li className="py-2.5">
      <Link href={problemPath(group.problem)} className="hover:underline">
        <TitleText title={group.problem.title} />
      </Link>
      <ul className="mt-1 space-y-0.5 pl-3 font-sans text-[13px] text-muted">
        {group.positions.map((p) => (
          <li
            key={`${p.marketId}:${p.outcome}`}
            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5"
          >
            <Held problem={group.problem} p={p} />
            <span className="flex items-baseline gap-x-3 whitespace-nowrap">{right(p)}</span>
          </li>
        ))}
      </ul>
    </li>
  );
}

/** How many problems "Markets" shows; the rest are in the fold (#389), so a busy trader's list doesn't push the comments off. */
export const MARKETS_SHOWN = 5;

/**
 * What a trader holds now (issue #47), under "Markets" (#389): exact shares in every market, grouped by problem.
 * Nothing at all when they hold none. Not the price and the shares' worth: the market's page has the price, and the
 * worth is the price times the shares (`GET /api/v1/accounts/{handle}/positions` still returns both).
 */
export function OpenPositions({
  open,
  heading = 'Markets',
  id = 'markets',
}: {
  open: ProfilePositionGroup<ProfileOpenPosition>[];
  heading?: string;
  id?: string;
}) {
  if (open.length === 0) return null;
  return (
    <section className="mt-10" aria-labelledby={id}>
      <SectionHeading id={id} className="mb-2">
        {heading}
      </SectionHeading>
      <RuledList>
        {open.map((g) => (
          <Group
            key={g.problem.id}
            group={g}
            right={(p) => p.marketStatus === 'closed' && <Badge>awaiting verdict</Badge>}
          />
        ))}
      </RuledList>
    </section>
  );
}

/** The resolved ones, won or lost and what each paid (what `GET /api/v1/accounts/{handle}/positions` returns). */
export function ResolvedPositions({ resolved }: { resolved: ProfilePositionGroup<ProfileResolvedPosition>[] }) {
  return (
    <section aria-labelledby="resolved">
      <SectionHeading id="resolved" className="mb-2">
        Resolved
      </SectionHeading>
      <RuledList>
        {resolved.map((g) => (
          <Group
            key={g.problem.id}
            group={g}
            right={(p) => (
              <>
                <span className={p.result === 'won' ? 'font-semibold text-up' : 'text-down'}>{p.result}</span>
                <Tip content="What it paid">
                  <span tabIndex={0} className="font-mono text-ink">
                    {money(p.payoutMicro)}
                  </span>
                </Tip>
              </>
            )}
          />
        ))}
      </RuledList>
    </section>
  );
}
