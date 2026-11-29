/**
 * The platform's saved copy of a repository (#148) as pages show it: where its file explorer is, who may see a
 * submission's, and how a file's bytes become text that is safe to read. Pure and client-safe.
 */
import type { ProblemRef } from './links';

/**
 * Whether a submission's files are shown to the viewer: once it passed, to everyone; before, only to its submitter
 * and admins, so an undecided proof isn't copied from qedmarket while it is checked.
 */
export function canSeeSubmissionSource(
  submission: { status: string; accountId: string },
  viewer: { accountId: string; admin: boolean } | null,
): boolean {
  return submission.status === 'passed' || (!!viewer && (viewer.admin || viewer.accountId === submission.accountId));
}

export type SourceOf = 'challenge' | 'submission';

/** A path in the repository as URL segments, each encoded. */
const segments = (path: string) =>
  path
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join('/');

/**
 * The file explorer of a problem's challenge, at a directory or a file (`/problems/<number>/source/<path>`).
 * `challengeId`: which of the problem's challenges, when it has several.
 */
export function problemSourcePath(problem: Pick<ProblemRef, 'number'>, path = '', challengeId?: string): string {
  const at = segments(path);
  const base = `/problems/${problem.number}/source${at ? `/${at}` : ''}`;
  return challengeId ? `${base}?${new URLSearchParams({ challenge: challengeId })}` : base;
}

/**
 * The explorer of the challenge of one of a problem's markets, at a file: names the challenge only when the
 * problem's markets are on several.
 */
export function challengeExplorerPath(
  problem: Pick<ProblemRef, 'number'>,
  markets: { challenge: { id: string } }[],
  challengeId: string,
  path = '',
): string {
  const several = new Set(markets.map((m) => m.challenge.id)).size > 1;
  return problemSourcePath(problem, path, several ? challengeId : undefined);
}

/** A challenge's explorer by its id: redirects to its problem's (`/challenges/<id>/source`). */
export const challengeSourcePath = (id: string) => `/challenges/${id}/source`;

/** The file explorer of a submission's repository (`/submissions/<id>/source/<path>`). */
export function submissionSourcePath(id: string, path = ''): string {
  const at = segments(path);
  return `/submissions/${id}/source${at ? `/${at}` : ''}`;
}

const apiBase = (of: SourceOf, id: string) =>
  `/api/v1/${of === 'challenge' ? 'challenges' : 'submissions'}/${id}/source`;

/** The API's listing, one file's bytes ("raw"), and the whole archive. */
export const sourceApiPath = (of: SourceOf, id: string) => apiBase(of, id);
export const sourceFileApiPath = (of: SourceOf, id: string, path: string) =>
  `${apiBase(of, id)}/file?${new URLSearchParams({ path })}`;
export const sourceArchiveApiPath = (of: SourceOf, id: string) => `${apiBase(of, id)}/archive`;

/**
 * The path a page is asked for, from its catch-all segments, or null when it isn't one: an empty,
 * `.` or `..` segment, or one holding `/`, `\` or NUL. Nothing outside the copy can be named, but such a path is
 * refused (404) rather than resolved.
 */
export function explorerPath(segments: string[] | undefined): string | null {
  let parts: string[];
  try {
    // As the route gives them: still percent-encoded.
    parts = (segments ?? []).map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
  for (const p of parts) {
    if (p === '' || p === '.' || p === '..' || /[/\\\u0000]/.test(p) || p.length > 1024) return null;
  }
  return parts.join('/');
}

/** A file's bytes as text to show: UTF-8, anything that isn't shown as U+FFFD. Never HTML. */
export function asText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

const mark = (c: string) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`;

/**
 * Characters that change how text around them is shown, so that what a reader sees isn't what the file holds
 * ("Trojan Source"): the bidirectional controls, and in names every control character.
 */
const BIDI = new RegExp('[\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]', 'g');
const CONTROL = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]', 'g');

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
