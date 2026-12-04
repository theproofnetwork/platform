import Link from 'next/link';
import { InstitutionMark } from '@/components/InstitutionMark';
import { ScrollArea, Table, TableBody, Td, Th } from '@/components/ui';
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
      <Table>
        <thead>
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
        <TableBody>
          {rows.map((r) => {
            const you = r.name === yours;
            return (
              <tr
                key={r.name}
                className={you ? 'group bg-highlight font-semibold' : 'group'}
                aria-current={you ? 'true' : undefined}
              >
                <Td numeric>{r.rank}</Td>
                <Td className="pl-4 font-serif text-[15px]">
                  <InstitutionMark name={r.name} logos={logos} className="mr-1.5" />
                  <Link href={institutionPath(r.name)} className="hover:underline">
                    {r.name}
                  </Link>
                  {you && <span className="ml-2 font-sans text-xs font-normal text-muted">yours</span>}
                </Td>
                <Td numeric className="pl-5">
                  {r.traders}
                </Td>
                <Td numeric className="pl-5">
                  <Gain micro={r.gainMicro} />
                </Td>
                <Td numeric className="pl-5">
                  <Gain micro={r.averageGainMicro} />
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
  );
}
