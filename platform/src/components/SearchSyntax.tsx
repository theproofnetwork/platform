import { FIELD_HELP } from '@/lib/query';
import { Table, Td, Th } from '@/components/ui';

/** Help for the search syntax (`lib/query.ts`), behind the home page's `?`. From acceptodds. */
export function SearchSyntax() {
  return (
    <>
      <p>
        Words search challenge titles, Lean names, descriptions and Lean statements, best match first; the last one may
        be half-typed. <code>&quot;a phrase&quot;</code> matches in order, <code>-word</code> excludes. Terms are ANDed;
        use <code>OR</code> and <code>( )</code> to group, and <code>-</code> before a filter or group to negate it.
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
        Numbers and dates take <code>: = != &gt; &lt; &gt;= &lt;=</code>; text filters take <code>:</code> and{' '}
        <code>!=</code>. Quote a value with spaces. For example:{' '}
        <code>(verifier:lean OR repo:mathlib) prime yes&gt;=60 due&lt;2028 -status:resolved</code>
      </p>
    </>
  );
}
