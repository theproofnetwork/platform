import Link from 'next/link';
import { InstitutionMark } from '@/components/InstitutionMark';
import { cn, ScrollArea, Table, TableBody, Td, Th } from '@/components/ui';
import { institutionPath, type InstitutionRow, type InstitutionSort } from '@/lib/institutions';
import { Gain } from './Gain';

/** The columns that rank, in order, with what each heading says and means. */
export interface InstitutionColumn {
  sort: InstitutionSort;
  phrase: string;
  label: string;
  title: string;
}

/**
 * On a phone a row is a block (#333), as in the traders' ranking (`RankingTable`): the rank, the institution and its
 * traders, then the three figures under their names. The headings are hidden there; "Order by" above the table sorts.
 */
const ROW =
  'max-sm:grid max-sm:grid-cols-[1.75rem_repeat(3,minmax(0,1fr))] max-sm:gap-x-2 max-sm:gap-y-1 max-sm:border-b max-sm:border-rule max-sm:px-2 max-sm:py-3';
const CELL = 'max-sm:min-w-0 max-sm:p-0 max-sm:text-left';
const FIGURE = `${CELL} max-sm:row-start-2 max-sm:text-xs max-sm:before:mb-0.5 max-sm:before:block max-sm:before:font-sans max-sm:before:text-[11px] max-sm:before:font-normal max-sm:before:text-muted`;

/**
 * The table of the ranking of institutions (#362), apart from the page so that it can be rendered without a database: a
 * rank, the institution with its mark (`InstitutionMark`, left of the name, which stays the link), its traders, and one
 * column for each way to rank. A heading links to that order, the most first; on the column already sorted, to the other
 * direction: plain links, so it works without JavaScript. The viewer's own institution is marked.
 */
export function InstitutionsTable({
  rows,
  columns,
  sort,
  order,
  yours,
  href,
  logos,
}: {
  rows: InstitutionRow[];
  columns: InstitutionColumn[];
  sort: InstitutionSort;
  order: 'asc' | 'desc';
  yours: string | null;
  href: (patch: { sort?: InstitutionSort; order?: 'asc' | 'desc' }) => string;
  /** The names that have a logo in our cache; the others show a monogram. */
  logos?: ReadonlySet<string>;
}) {
  return (
    <ScrollArea>
      <Table className="max-sm:block">
        <thead className="max-sm:hidden">
          <tr>
            <Th numeric className="w-10">
              #
            </Th>
            <Th className="pl-4">Institution</Th>
            <Th numeric className="pl-5" title="How many traders are from it">
              Traders
            </Th>
            {columns.map((c) => {
              const on = c.sort === sort;
              return (
                <Th
                  key={c.sort}
                  numeric
                  className="pl-5 whitespace-nowrap"
                  aria-sort={on ? (order === 'desc' ? 'descending' : 'ascending') : undefined}
                >
                  <Link
                    href={on ? href({ order: order === 'desc' ? 'asc' : 'desc' }) : href({ sort: c.sort })}
                    title={c.title}
                    className={on ? 'text-ink underline' : 'hover:underline'}
                  >
                    {c.label}
                    <span aria-hidden="true" className="ml-0.5 inline-block w-2.5 text-[10px]">
                      {on ? (order === 'desc' ? '▼' : '▲') : ''}
                    </span>
                  </Link>
                </Th>
              );
            })}
          </tr>
        </thead>
        <TableBody className="max-sm:block">
          {rows.map((r) => {
            const you = r.name === yours;
            return (
              <tr
                key={r.name}
                className={cn('group', ROW, you && 'bg-highlight font-semibold')}
                aria-current={you ? 'true' : undefined}
              >
                <Td numeric className={cn(CELL, 'max-sm:col-start-1 max-sm:row-start-1')}>
                  {r.rank}
                </Td>
                <Td
                  className={cn(
                    'pl-4 font-serif text-[15px]',
                    CELL,
                    'max-sm:col-[2/4] max-sm:row-start-1 max-sm:truncate max-sm:text-base',
                  )}
                >
                  <InstitutionMark name={r.name} logos={logos} className="mr-1.5" />
                  <Link href={institutionPath(r.name)} className="hover:underline max-sm:-my-2.5 max-sm:py-2.5">
                    {r.name}
                  </Link>
                  {you && <span className="ml-2 font-sans text-xs font-normal text-muted">yours</span>}
                </Td>
                <Td
                  numeric
                  className={cn(
                    'pl-5',
                    CELL,
                    "max-sm:col-start-4 max-sm:row-start-1 max-sm:text-right max-sm:text-xs max-sm:text-muted max-sm:after:content-['_traders']",
                  )}
                >
                  {r.traders}
                </Td>
                <Td numeric label="Gain" className={cn('pl-5', FIGURE, 'max-sm:col-start-2')}>
                  <Gain micro={r.gainMicro} />
                </Td>
                <Td numeric label="Average gain" className={cn('pl-5', FIGURE, 'max-sm:col-start-3')}>
                  <Gain micro={r.averageGainMicro} />
                </Td>
                <Td numeric label="Proofs" className={cn('pl-5', FIGURE, 'max-sm:col-start-4')}>
                  {r.proofs}
                </Td>
              </tr>
            );
          })}
        </TableBody>
      </Table>
    </ScrollArea>
  );
}
