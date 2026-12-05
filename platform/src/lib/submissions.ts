import type { MarketJson, PositionJson } from '@/components/market-types';
import type { Fields, Values } from './contract/parameters';
import type { RunProgress } from './run-progress';
import type { SubmissionStatus } from './submission-summary';

/**
 * Proof submissions as the pages show them (issue #68): which markets one
 * counts for, which market a new one is sent to, what a pass pays the viewer,
 * and their statuses in words. Pure and client-safe; the rules are the
 * engine's (`server/verification/outcome.ts`).
 */

/** Submissions per page of a problem's table. */
export const SUBMISSIONS_PAGE = 50;

/** The viewer's own submissions a problem's page lists (#78), and reads again while one waits (#301). */
export const MY_SUBMISSIONS_SHOWN = 50;

/**
 * How long after a `couldnt_finish` its author may submit the same code again, also past the due
 * date, and a market it was made in time for waits for it instead of resolving NO (issue #85).
 * Two days, decided on PR #119; admins are told when a market starts to wait.
 */
export const RESUBMIT_WINDOW_MS = 2 * 86_400_000;

/**
 * Reasons of a `couldnt_finish` that give no such wait: its own account's day of copies was used up, so it
 * was never started (pen-test RP8-1: that must not hold a market past its due date).
 */
export const NO_RESUBMIT_WINDOW = [
  'too_many_snapshots',
  // An operator gave up on it (issue #109): nothing is left to wait for.
  'abandoned',
];

export interface RepositoryLocator {
  git: { repoUrl: string; commit: string };
  params: Record<string, unknown>;
}

/** An export its submitter uploaded (issue #33). `source` is their word only. */
export interface ExportLocatorJson {
  export: { sha256: string; bytes: number };
  source: string | null;
  params?: Values;
}

export function isExport(locator: SubmissionJson['locator']): locator is ExportLocatorJson {
  return 'export' in locator;
}

/** A submission in a few words: its repository at a commit, or its export by hash. */
export function locatorName(locator: SubmissionJson['locator']): string {
  if (isExport(locator)) return `export ${locator.export.sha256.slice(0, 12)}`;
  const m = /github\.com\/([^/]+\/[^/]+)$/.exec(locator.git.repoUrl);
  return `${m ? m[1] : locator.git.repoUrl}@${locator.git.commit.slice(0, 7)}`;
}

/** The wire form of `S.Submission` (`GET /submissions/{id}`). */
export interface SubmissionJson {
  id: string;
  url: string;
  challengeId: string;
  verifierId: string;
  method?: string;
  methodLabel?: string;
  submitter: string;
  locator: RepositoryLocator | ExportLocatorJson;
  snapshot: { commit: string; sha256: string; bundleSha256: string } | null;
  /** The browsable copy of its repository's text files (#148); null when none was kept. */
  sources: { sha256: string; page: string; url: string } | null;
  sourceUrl: string | null;
  status: SubmissionStatus;
  reason: string | null;
  message: string | null;
  evidenceUrl: string | null;
  createdAt: string;
  countsAt: string;
  decidedAt: string | null;
  /** Not run yet: every open market it counts for is paused by an admin (issue #16). */
  held?: boolean;
  /** Its run's steps while it waits for a verdict (#301); null before it has a run and once it is decided. */
  progress?: RunProgress | null;
}

/** What a held submission waits for, to a person. */
export const HELD_TEXT = 'Held: the markets it counts for are paused by an admin. It is verified once one is resumed.';

type Pair = { challengeId: string; verifierId: string };
const onPair = (m: MarketJson, p: Pair) => m.challenge.id === p.challengeId && m.verifier.id === p.verifierId;

/**
 * The markets a submission counts for: those on its challenge and verifier
 * whose due date is not before it counts as made (`countsAt`). A pass resolves the open ones YES.
 */
export function countsFor(submission: Pair & { countsAt: string }, markets: MarketJson[]): MarketJson[] {
  const made = Date.parse(submission.countsAt);
  return markets.filter((m) => onPair(m, submission) && Date.parse(m.dueAt) >= made);
}

/** A (challenge, verifier) pair the problem's markets are on, and what a submission on it now would count for. */
export interface Target {
  challengeId: string;
  verifierId: string;
  /** The open markets a submission made now counts for, the soonest due first. Empty: nothing to submit to. */
  open: MarketJson[];
  /** Every market on the pair. */
  markets: MarketJson[];
}

/**
 * Where a proof of the problem can go: one target per (challenge, verifier)
 * pair, in the order of their soonest market. Usually one. A submission is
 * sent to any of `open` (the first): it is the same submission for all of them.
 */
export function targets(markets: MarketJson[], now: number = Date.now()): Target[] {
  const out: Target[] = [];
  for (const m of markets) {
    let t = out.find((x) => onPair(m, x));
    if (!t) {
      t = { challengeId: m.challenge.id, verifierId: m.verifier.id, open: [], markets: [] };
      out.push(t);
    }
    t.markets.push(m);
    if (m.status === 'open' && Date.parse(m.dueAt) > now) t.open.push(m);
  }
  return out;
}

/**
 * What the viewer's YES shares in `markets` pay if they resolve YES: one
 * unit per share. There is no prize for the proof itself (specs, notes:
 * "no other resolution reward besides trading"); the collateral goes back to
 * each market's creator.
 */
export function yesPayout(positions: PositionJson[], markets: MarketJson[]): bigint {
  const ids = new Set(markets.map((m) => m.id));
  let micro = 0n;
  for (const p of positions) if (p.outcome === 'yes' && ids.has(p.marketId)) micro += BigInt(p.sharesMicro);
  return micro;
}

/** Waiting for, or being given, a verdict. */
export function isPending(status: SubmissionStatus): boolean {
  return status === 'snapshotting' || status === 'queued' || status === 'verifying' || status === 'stalled';
}

/**
 * How often the submit page reloads its list, in ms, or null for never. Often
 * while a listed submission waits for a verdict; slowly while a market is
 * unresolved, since others' undecided submissions aren't listed (issue #144)
 * and a pass can arrive with nothing pending in sight.
 */
export function pollEvery(statuses: SubmissionStatus[], markets: Pick<MarketJson, 'status'>[]): number | null {
  if (statuses.some(isPending)) return 10_000;
  return markets.some((m) => m.status !== 'resolved') ? 60_000 : null;
}

/** A status in words, for a table cell. */
export const STATUS_LABEL: Record<SubmissionStatus, string> = {
  snapshotting: 'copying repository',
  queued: 'queued',
  verifying: 'verifying',
  passed: 'passed',
  rejected: 'rejected',
  couldnt_finish: 'couldn’t finish',
  stalled: 'stalled (on our side)',
};

/** A status's colour: green for a pass, red for a rejection, ink while pending, else muted. */
export function statusClass(status: SubmissionStatus): string {
  if (status === 'passed') return 'text-up';
  if (status === 'rejected') return 'text-down';
  return isPending(status) ? 'text-ink' : 'text-muted';
}

/** What a status means, in a sentence, for a submission's page. */
export const STATUS_TEXT: Record<SubmissionStatus, string> = {
  snapshotting: 'Its repository is being copied. It already counts as submitted at the time below.',
  queued:
    'Its run waits for a machine, or is being verified. One run of the verifier decides it; this page reloads until it has.',
  verifying: 'Being verified.',
  passed: 'The verifier accepted the proof. Every open market it counts for resolves YES.',
  rejected: 'The verifier rejected the proof.',
  couldnt_finish:
    'The check could not finish (a limit was hit, or something failed), so there is no verdict on the proof. Its submitter may submit the same commit again, also past the due date for 2 days after this result; until then the markets it counts for don’t resolve NO.',
  stalled: 'Something failed on our side; the operators are looking. This is never a verdict on the proof.',
};

/**
 * A verdict's message as words and what follows them on lines of their own, such as the end of a failed step's
 * log (#313). Both are plain text from a run of submitted code: shown as text, never as Markdown or HTML.
 */
export function messageParts(message: string): { words: string; log: string | null } {
  const at = message.indexOf('\n');
  if (at < 0) return { words: message, log: null };
  return { words: message.slice(0, at), log: message.slice(at + 1) || null };
}

/** The first 7 characters of a commit, as GitHub shows it. */
export const shortCommit = (commit: string) => commit.slice(0, 7);

/** A GitHub repository's `owner/name`, from its https URL. */
export const repoName = (repoUrl: string) => repoUrl.replace(/^https:\/\/github\.com\//, '');

/** Whether a URL is a plain https URL, safe to put in a link. */
export const isPlainHttps = (url: string) => /^https:\/\/[^\s<>]+$/.test(url);

/**
 * A repository field as people fill it: a repository's URL, or a link to a
 * commit or a tree in it, which also names the commit. Trimmed, without a
 * trailing slash or `.git`. Anything else is returned as typed, for the API
 * to refuse with its reason.
 */
export function splitRepoLink(text: string): { repoUrl: string; commit: string | null } {
  const t = text.trim();
  const m =
    /^(https:\/\/github\.com\/[^/\s]+\/[^/\s]+?)(?:\.git)?(?:\/(?:commit|tree)\/([0-9a-fA-F]{40})(?:\/\S*)?)?\/?$/.exec(
      t,
    );
  if (!m) return { repoUrl: t, commit: null };
  return { repoUrl: m[1], commit: m[2] ? m[2].toLowerCase() : null };
}

/** What the form holds for a verifier's field: text for strings and numbers, a boolean, or the chosen options. */
export type FieldInput = string | boolean | string[];

/**
 * A submission locator from the form, or what is wrong with it. Only the
 * shape is made here: the API checks every value against the verifier's
 * fields (`checkValues`) and says what is wrong.
 */
export function buildLocator(
  repo: string,
  commit: string,
  fields: Fields,
  inputs: Record<string, FieldInput>,
): { locator: { git: { repoUrl: string; commit: string }; params: Values } } | { problem: string } {
  const link = splitRepoLink(repo);
  const sha = (commit.trim() || link.commit || '').toLowerCase();
  if (!link.repoUrl) return { problem: 'Enter the repository’s URL.' };
  if (!/^[0-9a-f]{40}$/.test(sha)) return { problem: 'Enter the commit’s full 40-character hash.' };
  const built = paramsFromInputs(fields, inputs);
  if ('problem' in built) return built;
  const { params } = built;
  return { locator: { git: { repoUrl: link.repoUrl, commit: sha }, params } };
}

/** A verifier's field values from the form, or what is missing or wrong. */
export function paramsFromInputs(
  fields: Fields,
  inputs: Record<string, FieldInput>,
): { params: Values } | { problem: string } {
  const params: Values = {};
  for (const [name, field] of Object.entries(fields)) {
    const input = inputs[name];
    if (field.type === 'boolean') {
      params[name] = input === true;
      continue;
    }
    if (field.type === 'choices') {
      if (Array.isArray(input) && input.length > 0) params[name] = input;
      else if (!field.optional) return { problem: `Pick at least one ${field.label}.` };
      continue;
    }
    const text = typeof input === 'string' ? input.trim() : '';
    if (!text) {
      if (field.optional) continue;
      return { problem: `Enter the ${field.label}.` };
    }
    if (field.type === 'integer') {
      if (!/^-?\d+$/.test(text)) return { problem: `${field.label} must be a whole number.` };
      params[name] = Number(text);
    } else params[name] = text;
  }
  return { params };
}

/** What the submit endpoint's error codes mean, to a person. */
export const SUBMIT_MESSAGES: Record<string, string> = {
  market_closed: 'The due date has passed: this market takes no new submissions.',
  market_not_open: 'This market is no longer open.',
  too_many_snapshots: 'You have too many repositories being copied. Wait for one to finish.',
  unauthorized: 'You are signed out: your session has ended.',
  rate_limited: 'Too many requests. Wait a moment.',
  verifier_not_ready: 'The verifier is being prepared. Try again in a few minutes.',
  verifier_unusable: 'The verifier can’t run right now, so it takes no submissions.',
  exports_not_supported: 'This statement’s verifier judges repositories only: submit a repository instead.',
  export_not_uploaded: 'The file isn’t in the store, or the upload is too old. Upload it again.',
  too_many_uploads: 'You have uploaded too much today. Try again tomorrow.',
  exports_unavailable: 'Uploads of exports aren’t available on this server.',
};

/** What `GET /verifiers/{id}` says of a verifier: whether it can take markets and submissions. */
export interface VerifierStatus {
  state: 'ready' | 'preparing' | 'failed' | 'blocked';
  reason: string | null;
}

/** Why a statement's verifier takes no submissions now, to a person; null when it takes them (issue #82). */
export function verifierNotice(status: VerifierStatus | undefined): string | null {
  if (!status || status.state === 'ready') return null;
  if (status.state === 'preparing') {
    return 'The verifier for this statement is being prepared. Submissions open in a few minutes.';
  }
  const why = status.reason ? ` (${status.reason})` : '';
  if (status.state === 'blocked') {
    return `The verifier for this statement was blocked by the operators${why}. It takes no submissions for now.`;
  }
  return `The verifier for this statement can’t run right now${why}. It takes no submissions until the operators fix it.`;
}
