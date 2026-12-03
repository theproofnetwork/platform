import type { ReactNode } from 'react';
import Link from 'next/link';
import { OUTCOME } from '@/components/outcome';
import { Badge, RuledList, SectionHeading, Tip } from '@/components/ui';
import { money, pct, shares } from '@/lib/format';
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

/**
 * A trader's positions on their profile (issue #47): exact shares in every
 * market, grouped by problem, then the resolved ones with won or lost. What
 * `GET /api/v1/accounts/{handle}/positions` returns.
 */
export function ProfilePositions({
  open,
  resolved,
}: {
  open: ProfilePositionGroup<ProfileOpenPosition>[];
  resolved: ProfilePositionGroup<ProfileResolvedPosition>[];
}) {
  return (
    <>
      <section className="mt-10" aria-labelledby="positions">
        <SectionHeading id="positions" className="mb-2">
          Positions
        </SectionHeading>
        {open.length === 0 ? (
          <div className="py-4 text-muted italic">No open positions.</div>
        ) : (
          <RuledList>
            {open.map((g) => (
              <Group
                key={g.problem.id}
                group={g}
                right={(p) => (
                  <>
                    {p.marketStatus === 'closed' && <Badge>awaiting verdict</Badge>}
                    <Tip content="The market's price now">
                      <span tabIndex={0}>at {pct(p.price)}</span>
                    </Tip>
                    <Tip content="Shares × price: not what selling pays">
                      <span tabIndex={0} className="font-mono text-ink">
                        {money(p.markMicro)}
                      </span>
                    </Tip>
                  </>
                )}
              />
            ))}
          </RuledList>
        )}
      </section>

      {resolved.length > 0 && (
        <section className="mt-10" aria-labelledby="resolved">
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
      )}
    </>
  );
}
