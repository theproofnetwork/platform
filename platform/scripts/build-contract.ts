/** Writes the contract's JSON Schemas to `runner/contract/`; a test fails when they are stale. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { contractSchemas } from './contract-schemas';

const dir = fileURLToPath(new URL('../../runner/contract/', import.meta.url));
mkdirSync(dir, { recursive: true });
for (const [name, text] of Object.entries(contractSchemas())) writeFileSync(`${dir}${name}`, text);
