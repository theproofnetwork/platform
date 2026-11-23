/**
 * Compiles the runner's job schema into plain code, `job.validate.js`:
 * Workers forbids generating code at runtime, which is how ajv works.
 * Run by `npm run schemas:sync`; a test fails when it is stale.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generateValidator } from './validators';

const to = fileURLToPath(new URL('../src/server/verification/job.validate.js', import.meta.url));
writeFileSync(to, generateValidator());
