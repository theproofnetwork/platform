/**
 * What the problem page tells about the Lean verifier (issue #77): the Lean
 * version it checks with. Hardcoded for the Lean verifier until verifiers
 * declare such facts themselves (the follow-up issue, through tags or GitHub
 * releases). Mathlib is not shown: it isn't fixed by the verifier, each
 * challenge brings its own.
 */

/** The folders of this repository's Lean verifiers: `lean` holds the toolchain `lean-v2` is built from. */
export const LEAN_VERIFIER_FOLDERS = ['verifiers/lean', 'verifiers/lean-v2'];

/**
 * The Lean release the verifier checks with: `lean.version` in
 * `verifiers/lean/toolchain.lock`. A copy, since the platform is built from
 * `platform/` alone; `tests/unit/lean-verifier.test.ts` fails when they differ.
 * It is the version at this build, which a verifier pinned at an older commit
 * may not use: the follow-up issue reads it from the verifier's own commit.
 */
export const LEAN_VERIFIER_LEAN = 'v4.34.0-rc2';

export function isLeanVerifier(v: { locator: { folder: string } }): boolean {
  return LEAN_VERIFIER_FOLDERS.includes(v.locator.folder);
}

/** A version or revision as shown: letters, digits and `.-+_` only, at most 40 characters; else null. */
export function cleanVersion(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z0-9._+-]{1,40}$/.test(v) ? v : null;
}
