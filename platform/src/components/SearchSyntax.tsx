import { FIELD_HELP } from '@/lib/query';
import { Table, Td, Th } from '@/components/ui';

/** Help for the search syntax (`lib/query.ts`), behind the home page's `?`. From acceptodds. */
export function SearchSyntax() {
  return (
    <>
      <p className="mb-1.5">
        Words search titles, Lean names and statements. Narrow it with filters:
      </p>
      <Table className="text-xs">
        <thead>
          <tr>
            <Th>Filter</Th>
            <Th>Means</Th>
            <Th className="narrow:hidden">Also</Th>
          </tr>
        </thead>
        <tbody>
          {FIELD_HELP.map((f) => (
            <tr key={f.field}>
              <Td className="font-mono text-ink">{f.example}</Td>
              <Td>{f.means}</Td>
              <Td className="text-faint narrow:hidden">{f.aliases.map((a) => `${a}:`).join(' ')}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
      <p className="mt-1.5">
        <code>&quot;a phrase&quot;</code>, <code>-word</code> to exclude, <code>OR</code> to combine. For example:{' '}
        <code>prime yes&gt;=60 due&lt;2028</code>
      </p>
    </>
  );
}
