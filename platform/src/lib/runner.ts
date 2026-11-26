import { z } from 'zod';

const StringMap = z.record(z.string(), z.string());

/** What a run reports, as its evidence shows it. */
export const RunResult = z
  .object({
    verdict: z.enum(['passed', 'rejected', 'couldnt_finish']),
    reason: z.string(),
    message: z.string(),
    hashes: StringMap,
    versions: StringMap,
    logs: StringMap,
    machineId: z.string(),
    durationMs: z.number().int().nonnegative(),
    costCents: z.number().int().nonnegative(),
    rerun: z.string().meta({ description: 'How to repeat the check; empty if there is no short way.' }),
  })
  .meta({ id: 'RunResult' });
export type RunResult = z.infer<typeof RunResult>;
