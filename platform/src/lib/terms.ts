/**
 * The terms of use (`/terms`, issue #103): which version is in force, and
 * whether an account has agreed to it. Client-safe: no server imports.
 *
 * Change `TERMS_VERSION` whenever the text of `/terms` changes in substance.
 * Every signed-in person who agreed to an earlier version (or to none) is then
 * asked once, by `TermsBanner`, and their answer is stored through
 * `POST /api/v1/me/terms`. API keys are never refused for an old version.
 */

/** The version in force. A date, and `-draft` while no lawyer has checked the text. */
export const TERMS_VERSION = '2026-11-28-draft';

/** The day `TERMS_VERSION` took effect, as shown at the top of `/terms`. */
export const TERMS_EFFECTIVE = '28 November 2026';

/**
 * What a signed-in person must be asked: `first` if they never agreed to any
 * version (an account made by a sign-in link or an agent's code, or before
 * there were terms), `changed` if they agreed to an earlier one, `null` if
 * they agreed to this one.
 */
export function termsPrompt(acceptedVersion: string | null | undefined): 'first' | 'changed' | null {
  if (!acceptedVersion) return 'first';
  return acceptedVersion === TERMS_VERSION ? null : 'changed';
}
