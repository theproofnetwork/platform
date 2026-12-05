'use client';

import { AccountTick } from '@/components/AccountHandle';
import { InstitutionMark } from '@/components/InstitutionMark';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { Button, cn, ScrollArea, Table, TableBody, Td, Tip } from '@/components/ui';
import { compactMoney, pct, showsAsZero, signedCompactMoney } from '@/lib/format';
import { userPath } from '@/lib/paths';
import { institutionPath } from '@/lib/institutions';
import { INSTITUTION_HIDDEN_TEXT, type RankingSort } from '@/lib/ranking';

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
  /** It has an institution that isn't shown yet (#343): a greyed placeholder that says why on hover. */
  institutionHidden: boolean;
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

/**
 * On a phone a row is a block (#333): the rank and the trader, the institution under it, then the six figures, three to
 * a line, each under its name. The same cells as the table, placed by a grid, so the table on a wider screen is as it
 * was and no figure sits off screen. The figure the rows are ordered by is bold.
 */
const ROW =
  'max-sm:grid max-sm:grid-cols-[1.75rem_repeat(3,minmax(0,1fr))] max-sm:gap-x-2 max-sm:gap-y-1 max-sm:border-b max-sm:border-rule max-sm:px-2 max-sm:py-3';
const CELL = 'max-sm:min-w-0 max-sm:p-0 max-sm:text-left';
/** A figure with its name above it (`label`, which `Td` writes before it). */
const FIGURE = `${CELL} max-sm:text-xs max-sm:before:mb-0.5 max-sm:before:block max-sm:before:font-sans max-sm:before:text-[11px] max-sm:before:font-normal max-sm:before:text-muted`;
const PLACE = {
  netWorth: 'max-sm:col-start-2 max-sm:row-start-3',
  realised: 'max-sm:col-start-3 max-sm:row-start-3',
  winRate: 'max-sm:col-start-4 max-sm:row-start-3',
  volume: 'max-sm:col-start-2 max-sm:row-start-4',
  opened: 'max-sm:col-start-3 max-sm:row-start-4',
  proofs: 'max-sm:col-start-4 max-sm:row-start-4',
} as const;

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
  logos,
  all = false,
  columns,
  head,
  sorted,
}: {
  rows: RankRow[];
  me: string | null;
  /** An institution column, each name linking to its page (#362; its board on this ranking is linked from there, #239). */
  withInstitution?: boolean;
  /** The institutions that have an icon to show beside their name (`institutionLogoNames`), as a list to cross to the client. */
  logos?: string[];
  all?: boolean;
  columns: number;
  head: React.ReactNode;
  /** The column the rows are ordered by: bold on a phone, where the headings that name it are hidden (#333). */
  sorted?: RankingSort;
}) {
  const [opened, setOpened] = useState<Set<number>>(new Set());
  const logoSet = useMemo(() => new Set(logos), [logos]);
  const mine = all ? -1 : rows.findIndex((r) => r.handle === me);
  const parts = all ? rows.map((_, i) => ({ i })) : shownRows(rows.length, mine, opened);
  const bold = (column: RankingSort) => (sorted === column ? 'max-sm:font-semibold' : '');

  return (
    <>
      <ScrollArea>
        <Table className="max-sm:block">
          {head}
          <TableBody className="max-sm:block">
            {parts.map((p) => {
              if ('from' in p)
                return (
                  <tr key={`gap${p.from}`}>
                    <td colSpan={columns} className="py-1 text-center">
                      <Button
                        type="button"
                        variant="link"
                        className="font-sans text-xs max-sm:py-3 max-sm:text-sm"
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
                  className={cn('group', ROW, you && 'bg-highlight font-semibold')}
                  aria-current={you ? 'true' : undefined}
                >
                  <Td numeric className={cn(CELL, 'max-sm:col-start-1 max-sm:row-start-1', !r.listed && 'text-muted')}>
                    {r.rank}
                  </Td>
                  <Td
                    className={cn(
                      'pl-4 font-serif text-[15px]',
                      CELL,
                      'max-sm:col-[2/5] max-sm:row-start-1 max-sm:truncate max-sm:text-base',
                    )}
                  >
                    <Link href={userPath(r.handle)} className="hover:underline max-sm:-my-2.5 max-sm:py-2.5">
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
                    <Td
                      className={cn(
                        'pl-4 font-sans text-[13px] text-muted',
                        CELL,
                        'max-sm:col-[2/5] max-sm:row-start-2 max-sm:truncate',
                      )}
                    >
                      {r.institution ? (
                        <>
                          <InstitutionMark name={r.institution} logos={logoSet} className="mr-1.5" />
                          <Link href={institutionPath(r.institution)} className="hover:underline">
                            {r.institution}
                          </Link>
                        </>
                      ) : (
                        r.institutionHidden && (
                          <Tip content={INSTITUTION_HIDDEN_TEXT}>
                            <span
                              tabIndex={0}
                              role="img"
                              aria-label={`Institution hidden. ${INSTITUTION_HIDDEN_TEXT}`}
                              data-institution-hidden
                              className="inline-block h-[1.05em] w-24 cursor-help rounded-[1px] bg-ink/80 align-middle"
                            />
                          </Tip>
                        )
                      )}
                    </Td>
                  )}
                  <Td numeric label="Net worth" className={cn('pl-5', FIGURE, PLACE.netWorth, bold('netWorth'))}>
                    <Tip content={`Earned ${signedCompactMoney(r.profitMicro)} (net worth minus the grant)`}>
                      <span tabIndex={0} data-earned={r.profitMicro} className="cursor-help">
                        {compactMoney(r.netWorthMicro)}
                      </span>
                    </Tip>
                  </Td>
                  <Td
                    numeric
                    label="Realised"
                    className={cn(
                      'pl-5',
                      FIGURE,
                      PLACE.realised,
                      bold('realised'),
                      r.realisedMicro === null
                        ? 'text-faint'
                        : showsAsZero(r.realisedMicro)
                          ? ''
                          : tone(Number(r.realisedMicro)),
                    )}
                  >
                    {r.realisedMicro === null ? '—' : signedCompactMoney(r.realisedMicro)}
                  </Td>
                  <Td
                    numeric
                    label="Win rate"
                    className={cn(
                      'pl-5',
                      FIGURE,
                      PLACE.winRate,
                      bold('winRate'),
                      r.winRate === null ? 'text-faint' : tone(r.winRate - 0.5),
                    )}
                  >
                    {r.winRate === null ? '—' : pct(r.winRate)}
                  </Td>
                  <Td numeric label="Volume" className={cn('pl-5', FIGURE, PLACE.volume, bold('volume'))}>
                    {compactMoney(r.volumeMicro)}
                  </Td>
                  <Td numeric label="Opened" className={cn('pl-5', FIGURE, PLACE.opened, bold('opened'))}>
                    {r.openedMarkets}
                  </Td>
                  <Td numeric label="Proofs" className={cn('pl-5', FIGURE, PLACE.proofs, bold('proofs'))}>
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
