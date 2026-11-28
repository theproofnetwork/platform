import { z } from 'zod';

/**
 * What a verifier checks with (issue #79): the versions of the tools at the
 * commit it is pinned to, e.g. `{ lean: "v4.34.0-rc2" }`. Declared when it is
 * registered and never changed after, like the commit itself, so a later
 * release can't change what an old market says it was checked with.
 *
 * Shown on the verifier card and page, so both the names and the values are
 * plain strings only: no spaces, markup or lookalike letters. Client-safe.
 */

/** A tool's name: lower case `a-z0-9-`, starting with a letter, e.g. `lean`. */
const TOOL = /^[a-z][a-z0-9-]{0,23}$/;
/**
 * A version or revision: letters, digits and `.-+_`, at most 40 characters, not starting with `-`
 * (it would read as a command-line flag, `--help`), e.g. `v4.34.0-rc2`.
 */
const VERSION = /^[A-Za-z0-9._+][A-Za-z0-9._+-]{0,39}$/;
/**
 * Words that name a moving target, not a version: a verifier pinned to a commit
 * can't check with "latest" (#95's review). Compared ignoring case.
 */
export const RESERVED_VERSIONS = ['latest', 'stable', 'nightly', 'main', 'master', 'head', 'any', 'none'];
export const MAX_VERSIONS = 5;

function isReserved(v: string): boolean {
  return RESERVED_VERSIONS.includes(v.toLowerCase());
}

/** A version as shown, else null. */
export function cleanVersion(v: unknown): string | null {
  return typeof v === 'string' && VERSION.test(v) && !isReserved(v) ? v : null;
}

export const VerifierVersions = z
  .record(
    z.string().regex(TOOL, 'a tool’s name: lower case a-z, 0-9 and -, starting with a letter, at most 24'),
    z
      .string()
      .regex(VERSION, 'a plain version: letters, digits and . - + _, not starting with -, at most 40 characters')
      .refine((v) => !isReserved(v), `a version, not ${RESERVED_VERSIONS.join(', ')}`),
  )
  .refine((v) => Object.keys(v).length <= MAX_VERSIONS, `at most ${MAX_VERSIONS} versions`);

export type VerifierVersions = Record<string, string>;

/**
 * The versions that are safe to show, in a stable order. The API refused
 * anything else at registration; this keeps a row written some other way (a
 * script, an old database) from putting other text on a page.
 */
export function cleanVersions(v: unknown): VerifierVersions {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return {};
  const out: VerifierVersions = {};
  for (const [tool, version] of Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const clean = cleanVersion(version);
    if (TOOL.test(tool) && clean && Object.keys(out).length < MAX_VERSIONS) out[tool] = clean;
  }
  return out;
}

/** `lean` → "Lean": the tool's name as a label. */
export function toolLabel(tool: string): string {
  return tool.charAt(0).toUpperCase() + tool.slice(1);
}
