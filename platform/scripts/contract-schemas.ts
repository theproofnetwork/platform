import { z } from 'zod';
import { CheckVerdict, FetchLease, FetchReport, Lease, Manifest, Report } from '../src/lib/contract';

/** File name to content. */
export function contractSchemas(): Record<string, string> {
  const parts = {
    manifest: Manifest,
    lease: Lease,
    report: Report,
    verdict: CheckVerdict,
    'fetch-lease': FetchLease,
    'fetch-report': FetchReport,
  };
  return Object.fromEntries(
    Object.entries(parts).map(([name, schema]) => [
      `${name}.schema.json`,
      `${JSON.stringify(z.toJSONSchema(schema, { io: 'input' }), null, 2)}\n`,
    ]),
  );
}
