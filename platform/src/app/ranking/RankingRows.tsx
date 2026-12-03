'use client';

import { AccountTick } from '@/components/AccountHandle';
import Link from 'next/link';
import { useState } from 'react';
import { Button, cn, ScrollArea, SearchInput, Table, TableBody, Td, Tip } from '@/components/ui';
import { compactMoney, pct, showsAsZero, signedCompactMoney, signedPctTwoFigures } from '@/lib/format';
import { userPath } from '@/lib/paths';
import { institutionBoardPath } from '@/lib/nav';
import { INSTITUTION_HIDDEN_TEXT } from '@/lib/ranking';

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
  profitMicro: string;
  roi: number | null;
  winRate: number | null;
  volumeMicro: string;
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
/**
 * The return as the column shows it: its two significant figures (#355), and 0% when what was earned shows as 0,
 * the micro-units a trade leaves to the market maker (#349).
 */
const returnShown = (r: { roi: number | null; profitMicro: string }) =>
  r.roi === null || showsAsZero(r.profitMicro) ? '0%' : signedPctTwoFigures(r.roi);

function tone(v: number): string {
  return v > 0 ? 'text-up' : v < 0 ? 'text-down' : '';
}

/**
 * The ranking's table (#78): every trader, those after the top ten folded except around the viewer, whose row is
 * marked; above it, a search for a trader by handle, which shows every match. `head` is the server's header row,
 * whose headings sort the page by plain links.
 */
export function RankingTable({
  rows,
  me,
  withInstitution = false,
  columns,
  head,
}: {
  rows: RankRow[];
  me: string | null;
  /** An institution column, each name linking to its board (#239). */
  withInstitution?: boolean;
  columns: number;
  head: React.ReactNode;
}) {
  const [opened, setOpened] = useState<Set<number>>(new Set());
  const [query, setQuery] = useState('');
  const q = query.trim().replace(/^@/, '').toLowerCase();
  const list = q ? rows.filter((r) => r.handle.toLowerCase().includes(q)) : rows;
  const mine = q ? -1 : list.findIndex((r) => r.handle === me);
  const parts = q ? list.map((_, i) => ({ i })) : shownRows(list.length, mine, opened);

  return (
    <>
      <form role="search" onSubmit={(e) => e.preventDefault()} className="mt-2 max-w-xs">
        <SearchInput
          live="submit"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Find a trader"
          aria-label="Find a trader"
          className="text-sm"
        />
      </form>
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
                        show {p.to - p.from} more (#{list[p.from].rank}–{list[p.to - 1].rank})
                      </Button>
                    </td>
                  </tr>
                );
              const r = list[p.i];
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
                  <Td numeric className="pl-5">
                    {compactMoney(r.netWorthMicro)}
                  </Td>
                  <Td numeric className={`pl-5 ${showsAsZero(r.profitMicro) ? '' : tone(Number(r.profitMicro))}`}>
                    {signedCompactMoney(r.profitMicro)}
                  </Td>
                  <Td
                    numeric
                    className={`pl-5 ${r.roi === null ? 'text-faint' : returnShown(r) === '0%' ? '' : tone(r.roi)}`}
                  >
                    {r.roi === null ? '—' : returnShown(r)}
                  </Td>
                  <Td numeric className={`pl-5 ${r.winRate === null ? 'text-faint' : ''}`}>
                    {r.winRate === null ? '—' : pct(r.winRate)}
                  </Td>
                  <Td numeric className="pl-5">
                    {compactMoney(r.volumeMicro)}
                  </Td>
                  <Td numeric className="pl-5">
                    {r.proofs}
                  </Td>
                </tr>
              );
            })}
            {q && list.length === 0 && (
              <tr>
                <td colSpan={columns} className="py-4 text-center font-sans text-sm text-muted">
                  No trader matches “{query.trim()}”.
                </td>
              </tr>
            )}
          </TableBody>
        </Table>
      </ScrollArea>
    </>
  );
}
