/**
 * Copy the runner's published job schema into the platform:
 *
 *   npm run schemas:sync
 *
 * The platform's image is built from `platform/` alone, so it can't read
 * `runner/schemas/` at run time; it validates jobs with this copy instead
 * (`server/verification/job.ts`). Never edit the copy by hand: run this after
 * the runner's schema changes. `tests/unit/runner-contract.test.ts` fails
 * while the two differ.
 */
import { copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const from = fileURLToPath(new URL('../../runner/schemas/job.schema.json', import.meta.url));
const to = fileURLToPath(new URL('../src/server/verification/job.schema.json', import.meta.url));
copyFileSync(from, to);
console.info(`copied ${from} → ${to}`);
