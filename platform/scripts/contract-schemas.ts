import { z } from 'zod';
import {
  CheckVerdict,
  FetchLease,
  FetchReport,
  ImageLease,
  ImageReport,
  Lease,
  LeaseRequest,
  Manifest,
  Report,
} from '../src/lib/contract';

/** File name to content. */
export function contractSchemas(): Record<string, string> {
  const parts = {
    manifest: Manifest,
    lease: Lease,
    'lease-request': LeaseRequest,
    report: Report,
    verdict: CheckVerdict,
    'fetch-lease': FetchLease,
    'fetch-report': FetchReport,
    'image-lease': ImageLease,
    'image-report': ImageReport,
  };
  return Object.fromEntries(
    Object.entries(parts).map(([name, schema]) => [
      `${name}.schema.json`,
      `${JSON.stringify(z.toJSONSchema(schema, { io: 'input' }), null, 2)}\n`,
    ]),
  );
}
