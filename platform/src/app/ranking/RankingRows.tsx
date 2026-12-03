'use client';

import { AccountTick } from '@/components/AccountHandle';
import Link from 'next/link';
import { useState } from 'react';
import { Button, cn, ScrollArea, Table, TableBody, Td, Tip } from '@/components/ui';
import { compactMoney, pct, showsAsZero, signedCompactMoney } from '@/lib/format';
import { userPath } from '@/lib/paths';
import { institutionBoardPath } from '@/lib/nav';
import { INSTITUTION_MIN_ACCOUNTS, institutionHiddenReasonText, type InstitutionHiddenReason } from '@/lib/settings';

/** A ranking row as the page hands it over: amounts as strings of micro-units. */
export interface RankRow {
  rank: number;
  /** False for the viewer's own row when it isn't on the public list: only the viewer sees it, ranked where it would be. */
  listed: boolean;
  handle: string;
  isBot: boolean;
  /** The platform's own account: the official tick (#78). */
  official: boolean;
  /** The institution it signed up from (#239, #262); `null` for an agent's account. */
  institution: string | null;
  /** It has an institution that isn't shown (#343, #370): a greyed placeholder that says why on hover. */
  institutionHidden: boolean;
  /** Why it isn't shown (#370): the person hides it, or too few are from it. Without it, the person hides it. */
  institutionHiddenReason?: InstitutionHiddenReason | null;
  netWorthMicro: string;
  /** What it earned, net worth minus what it was given: shown on hovering the net worth (#356). */
  profitMicro: string;
  /** What it made in resolved markets (#356); `null` without one traded in. */
  realisedMicro: string | null;
  winRate: number | null;
  volumeMicro: string;
  /** How many markets it opened (#357). */
  openedMarkets: number;
  proofs: number;
}

/** Always shown: the top ones, and this many either side of the viewer. */
const TOP = 10;
const AROUND = 5;

/**
 * Which rows are shown (#78): the top {@link TOP}, the viewer's and {@link AROUND} either side, and every row of a
 * gap opened by its "show" button; the other runs fold into one such button each. `null` marks a folded run.
 */
export function shownRows(
  n: number,
  me: number,
  opened: ReadonlySet<number>,
): ({ i: number } | { from: number; to: number })[] {
  const out: ({ i: number } | { from: number; to: number })[] = [];
  const visible = (i: number) => i < TOP || (me >= 0 && Math.abs(i - me) <= AROUND);
  for (let i = 0; i < n;) {
    if (visible(i)) {
      out.push({ i });
      i++;
      continue;
    }
    let j = i;
    while (j < n && !visible(j)) j++;
    if (opened.has(i)) for (let k = i; k < j; k++) out.push({ i: k });
    else out.push({ from: i, to: j });
    i = j;
  }
  return out;
}

/** Green for a gain, red for a loss. */
/** Green above 0, red below; a win rate is toned against 50% (#356). */
function tone(v: number): string {
  return v > 0 ? 'text-up' : v < 0 ? 'text-down' : '';
}

/**
 * The ranking's table (#78): every trader, those after the top ten folded except around the viewer, whose row is
 * marked. `all` shows every row, none folded: the page has searched for a trader (#336), and what it sends is what
 * was found. `head` is the server's header row, whose headings sort the page by plain links.
 */
export function RankingTable({
  rows,
  me,
  withInstitution = false,
  all = false,
  columns,
  head,
  institutionMinAccounts = INSTITUTION_MIN_ACCOUNTS.default,
}: {
  rows: RankRow[];
  me: string | null;
  /** An institution column, each name linking to its board (#239). */
  withInstitution?: boolean;
  /** The setting a placeholder names when too few are from the institution (#370). */
  institutionMinAccounts?: number;
  all?: boolean;
  columns: number;
  head: React.ReactNode;
}) {
  const [opened, setOpened] = useState<Set<number>>(new Set());
  const hiddenText = (r: RankRow) =>
    institutionHiddenReasonText(r.institutionHiddenReason ?? 'person', institutionMinAccounts);
  const mine = all ? -1 : rows.findIndex((r) => r.handle === me);
  const parts = all ? rows.map((_, i) => ({ i })) : shownRows(rows.length, mine, opened);

  return (
    <>
      <ScrollArea>
        <Table>
          {head}
          <TableBody>
            {parts.map((p) => {
              if ('from' in p)
                return (
                  <tr key={`gap${p.from}`}>
                    <td colSpan={columns} className="py-1 text-center">
                      <Button
                        type="button"
                        variant="link"
                        className="font-sans text-xs"
                        onClick={() => setOpened((s) => new Set(s).add(p.from))}
                      >
                        show {p.to - p.from} more (#{rows[p.from].rank}–{rows[p.to - 1].rank})
                      </Button>
                    </td>
                  </tr>
                );
              const r = rows[p.i];
              const you = r.handle === me;
              return (
                <tr
                  key={r.handle}
                  className={cn(you && 'bg-highlight font-semibold')}
                  aria-current={you ? 'true' : undefined}
                >
                  <Td numeric className={cn(!r.listed && 'text-muted')}>
                    {r.rank}
                  </Td>
                  <Td className="pl-4 font-serif text-[15px]">
                    <Link href={userPath(r.handle)} className="hover:underline">
                      @{r.handle}
                    </Link>
                    <AccountTick official={r.official} className="ml-1" />
                    {you && (
                      <span className="ml-2 font-sans text-xs font-normal text-muted">
                        {r.listed ? (
                          'you'
                        ) : (
                          <Tip content="This list leaves out agents' accounts. Only you see this row.">
                            <span tabIndex={0} className="underline decoration-dotted underline-offset-2">
                              you, not listed
                            </span>
                          </Tip>
                        )}
                      </span>
                    )}
                  </Td>
                  {withInstitution && (
                    <Td className="pl-4 font-sans text-[13px] text-muted">
                      {r.institution ? (
                        <Link href={institutionBoardPath(r.institution)} className="hover:underline">
                          {r.institution}
                        </Link>
                      ) : (
                        r.institutionHidden && (
                          <Tip content={hiddenText(r)}>
                            <span
                              tabIndex={0}
                              role="img"
                              aria-label={`Institution hidden. ${hiddenText(r)}`}
                              data-institution-hidden={r.institutionHiddenReason ?? 'person'}
                              className="inline-block h-[1.05em] w-24 cursor-help rounded-[1px] bg-ink/80 align-middle"
                            />
                          </Tip>
                        )
                      )}
                    </Td>
                  )}
                  <Td numeric className="pl-5">
                    <Tip content={`Earned ${signedCompactMoney(r.profitMicro)} (net worth minus the grant)`}>
                      <span tabIndex={0} data-earned={r.profitMicro} className="cursor-help">
                        {compactMoney(r.netWorthMicro)}
                      </span>
                    </Tip>
                  </Td>
                  <Td
                    numeric
                    className={`pl-5 ${r.realisedMicro === null ? 'text-faint' : showsAsZero(r.realisedMicro) ? '' : tone(Number(r.realisedMicro))}`}
                  >
                    {r.realisedMicro === null ? '—' : signedCompactMoney(r.realisedMicro)}
                  </Td>
                  <Td numeric className={`pl-5 ${r.winRate === null ? 'text-faint' : tone(r.winRate - 0.5)}`}>
                    {r.winRate === null ? '—' : pct(r.winRate)}
                  </Td>
                  <Td numeric className="pl-5">
                    {compactMoney(r.volumeMicro)}
                  </Td>
                  <Td numeric className="pl-5">
                    {r.openedMarkets}
                  </Td>
                  <Td numeric className="pl-5">
                    {r.proofs}
                  </Td>
                </tr>
              );
            })}
          </TableBody>
        </Table>
      </ScrollArea>
    </>
  );
}
