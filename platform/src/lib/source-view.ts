/**
 * Source files as pages show them (#148): where a challenge's saved source is, and how its text is made safe to
 * read. Pure and client-safe.
 */

/** A challenge's saved source: the module file its snapshot kept, checked by the platform. */
export const savedSourcePath = (challengeId: string) => `/challenges/${challengeId}/source`;

const mark = (c: string) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`;

/**
 * Characters that change how text around them is shown, so that what a reader sees isn't what the file holds
 * ("Trojan Source"): the bidirectional controls, and in names every control character.
 */
const BIDI = /[؜‎‏‪-‮⁦-⁩]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g;

/** A file's text with each bidirectional control shown as `⟨U+202E⟩`. */
export const visibleText = (text: string) => text.replace(BIDI, mark);

/** A path with each control character shown as `⟨U+000A⟩`. */
export const visiblePath = (path: string) => path.replace(CONTROL, mark);
