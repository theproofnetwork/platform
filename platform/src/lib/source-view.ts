/**
 * The browsable copy of a repository (#148) as pages show it: who may see a submission's, where its pages are, and
 * how a file's bytes become text. Pure and client-safe.
 */

/**
 * Whether a submission's source is shown to the viewer: once it passed, to everyone; before, only to its submitter
 * and admins, so an undecided proof isn't copied from qedmarket while it is checked.
 */
export function canSeeSubmissionSource(
  submission: { status: string; accountId: string },
  viewer: { accountId: string; admin: boolean } | null,
): boolean {
  return submission.status === 'passed' || (!!viewer && (viewer.admin || viewer.accountId === submission.accountId));
}

export type SourceOf = 'challenge' | 'submission';

const base = (of: SourceOf, id: string) => `/${of === 'challenge' ? 'challenges' : 'submissions'}/${id}/source`;

/** The source page, optionally at a file. */
export function sourcePagePath(of: SourceOf, id: string, path?: string): string {
  return path ? `${base(of, id)}?${new URLSearchParams({ path })}` : base(of, id);
}

/** The API's listing, one file's bytes, and the whole archive. */
export const sourceApiPath = (of: SourceOf, id: string) => `/api/v1${base(of, id)}`;
export const sourceFileApiPath = (of: SourceOf, id: string, path: string) =>
  `${sourceApiPath(of, id)}/file?${new URLSearchParams({ path })}`;
export const sourceArchiveApiPath = (of: SourceOf, id: string) => `${sourceApiPath(of, id)}/archive`;

/** A file's bytes as text to show: UTF-8, anything that isn't shown as U+FFFD. Never HTML. */
export function asText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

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

/** Why a file isn't shown, in words. */
export const WHY_NOT_SHOWN: Record<'link' | 'name' | 'large' | 'binary' | 'capped', string> = {
  link: 'a link',
  name: 'its name isn’t plain text',
  large: 'larger than 1 MiB',
  binary: 'binary',
  capped: 'over the copy’s 20 MB',
};

/** "12.3 kB", "980 B". */
export function sizeLabel(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} kB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}
