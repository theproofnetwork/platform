import type { ChallengePresentationView } from './contract';
import { FORMATS, type Fields, type Values } from './contract/parameters';
import { buildLocator, paramsFromInputs, splitRepoLink, type FieldInput } from './submissions';
import type { CardVerifier } from './cards';

/**
 * The create page's rules (issue #72), pure and client-safe: the request
 * `POST /markets` takes, built from the form, and what its answers mean to a
 * person. The API checks everything again.
 */

/** A verifier as the form needs it: what its challenges are made of. */
export interface CreateVerifier {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  /** Whether a challenge names a repository at a commit. */
  source: 'required' | 'none';
  fields: Fields;
  presentation?: ChallengePresentationView;
  /** Whether it checks a challenge before its first market: then the market is pending a while. */
  checks: boolean;
  /** `preparing`: its images are being copied, and it takes markets once they are. */
  state: 'ready' | 'preparing';
  /** Verifier display metadata. */
  card: CardVerifier;
}

/**
 * The order the Open-market page offers verifiers in, the first picked (#78): the official ones, then those that
 * take markets now, each as listed (newest first). Stable, so ties keep their order.
 */
export function pickOrder<T extends { official: boolean; state: string }>(verifiers: T[]): T[] {
  return [...verifiers].sort(
    (a, b) => Number(b.official) - Number(a.official) || Number(b.state === 'ready') - Number(a.state === 'ready'),
  );
}

export interface NewStatementForm {
  title: string;
  description: string;
  verifier: CreateVerifier;
  repo: string;
  commit: string;
  inputs: Record<string, FieldInput>;
}

export interface CreateRequest {
  challenge?: string;
  newChallenge?: {
    title: string;
    description?: string;
    locator: { git?: { repoUrl: string; commit: string }; params: Values };
  };
  verifier?: string;
  problem?: string;
  dueAt: string;
  slug?: string;
  /** More than the usual collateral, in micro-units (issue #386); left out for the usual one. */
  collateralMicro?: string;
}

export type Built = { body: CreateRequest } | { problem: string };

/** Pick a ready verifier when possible. */
export function defaultVerifierIndex(verifiers: Pick<CreateVerifier, 'state'>[]): number {
  return Math.max(
    0,
    verifiers.findIndex((verifier) => verifier.state === 'ready'),
  );
}

const PINNED_FILE = /^(https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+)\/blob\/([a-f0-9]{40})\/([^?#]+)(?:[?#].*)?$/i;

export function pinnedFilePath(text: string): string | null {
  const match = PINNED_FILE.exec(text.trim());
  if (!match) return null;
  try {
    return decodeURIComponent(match[3]);
  } catch {
    return null;
  }
}

/** A pinned GitHub file URL contains enough information to suggest a Lean module. */
export function marketSource(text: string): { repoUrl: string; commit: string | null; module: string | null } {
  const file = PINNED_FILE.exec(text.trim());
  if (!file) return { ...splitRepoLink(text), module: null };
  const filePath = file[3];
  const moduleName = filePath.endsWith('.lean') ? filePath.slice(0, -5).replaceAll('/', '.') : '';
  return {
    repoUrl: file[1],
    commit: file[2].toLowerCase(),
    module: FORMATS.lean_module.test(moduleName) ? moduleName : null,
  };
}

/** An editable title suggestion from the declaration name the user supplied. */
export function suggestedMarketTitle(theorem: FieldInput | undefined): string {
  if (typeof theorem !== 'string' || !FORMATS.lean_name.test(theorem.trim())) return '';
  const name = theorem.trim().split('.').at(-1)!;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_+/g, ' ')
    .trim();
  if (!words || words.length > 300) return '';
  return words[0].toUpperCase() + words.slice(1);
}

export const DUE_PRESETS = [
  { value: 30, label: '30 days' },
  { value: 90, label: '90 days' },
  { value: 'year', label: '1 year' },
] as const;

/** Calendar days in the viewer's time zone, ending at 23:59 like the existing default. */
export function presetDue(preset: (typeof DUE_PRESETS)[number]['value'], now: Date = new Date()): string {
  if (preset === 'year') return defaultDue(now);
  const date = new Date(now);
  date.setDate(date.getDate() + preset);
  date.setHours(23, 59, 0, 0);
  return localInputValue(date);
}

/**
 * The due date from a `datetime-local` value, read in the viewer's time zone,
 * as the browser does. It must be in the future.
 */
export function dueFromLocal(value: string, now: Date = new Date()): { dueAt: string } | { problem: string } {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return { problem: 'Enter the due date and time.' };
  const due = new Date(value);
  if (Number.isNaN(due.getTime())) return { problem: 'Enter the due date and time.' };
  if (due.getTime() <= now.getTime()) return { problem: 'The due date must be in the future.' };
  return { dueAt: due.toISOString() };
}

/** The value for a `datetime-local` input, in the viewer's time zone. */
export function localInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The default due date: a year from now, at the end of that day. */
export function defaultDue(now: Date = new Date()): string {
  const d = new Date(now);
  d.setFullYear(d.getFullYear() + 1);
  d.setHours(23, 59, 0, 0);
  return localInputValue(d);
}

/**
 * The default due date for another market on a statement (issue #388): the usual one, a year from now, but not on a
 * day the statement already has a market due. Two people adding a market on the same day would get the same
 * default, and the second would be refused as `market_exists`; so it moves on by 30 days until the day is free.
 * `dues` are the existing markets' due dates, ISO.
 */
export function freeDefaultDue(dues: string[], now: Date = new Date()): string {
  const days = new Set(dues.map((d) => localInputValue(new Date(d)).slice(0, 10)));
  const date = new Date(now);
  date.setFullYear(date.getFullYear() + 1);
  date.setHours(23, 59, 0, 0);
  // A statement has a handful of markets: this ends within as many steps.
  for (let step = 0; step <= dues.length && days.has(localInputValue(date).slice(0, 10)); step += 1) {
    date.setDate(date.getDate() + 30);
  }
  return localInputValue(date);
}

/** Whether a market on the statement is already due at exactly this time (what `POST /markets` refuses as `market_exists`). */
export function dueIsTaken(dueLocal: string, dues: string[], now?: Date): boolean {
  const due = dueFromLocal(dueLocal, now);
  return 'dueAt' in due && dues.some((d) => new Date(d).getTime() === new Date(due.dueAt).getTime());
}

/** A slug as `MARKET_SLUG` takes it, or empty for the default. */
function slugOf(text: string): { slug?: string } | { problem: string } {
  const slug = text.trim();
  if (!slug) return {};
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(slug)) {
    return { problem: 'A slug is up to 60 lower-case letters, digits and dashes, starting with a letter or digit.' };
  }
  return { slug };
}

/** A market on a new statement: the challenge is made with it. */
export function buildNewMarket(
  form: NewStatementForm,
  dueLocal: string,
  slug: string,
  now?: Date,
  collateralMicro?: bigint,
): Built {
  const title = form.title.trim();
  if (!title) return { problem: 'Give the statement a title.' };
  if (title.length > 300) return { problem: 'The title is at most 300 characters.' };
  if (form.description.length > 20_000) return { problem: 'The description is at most 20,000 characters.' };
  let locator: NonNullable<CreateRequest['newChallenge']>['locator'];
  if (form.verifier.source === 'required') {
    const source = marketSource(form.repo);
    const built = buildLocator(
      source.repoUrl,
      form.commit.trim() || source.commit || '',
      form.verifier.fields,
      form.inputs,
    );
    if ('problem' in built) return built;
    locator = built.locator;
  } else {
    const built = paramsFromInputs(form.verifier.fields, form.inputs);
    if ('problem' in built) return built;
    locator = { params: built.params };
  }
  const due = dueFromLocal(dueLocal, now);
  if ('problem' in due) return due;
  const s = slugOf(slug);
  if ('problem' in s) return s;
  const description = form.description.trim();
  return {
    body: {
      newChallenge: { title, ...(description ? { description } : {}), locator },
      verifier: form.verifier.slug,
      dueAt: due.dueAt,
      ...s,
      ...(collateralMicro === undefined ? {} : { collateralMicro: collateralMicro.toString() }),
    },
  };
}

/** Another market on a statement a problem already has: only a due date is new. */
export function buildAnotherMarket(
  target: { challengeId: string; problemId: string },
  dueLocal: string,
  slug: string,
  now?: Date,
  collateralMicro?: bigint,
): Built {
  const due = dueFromLocal(dueLocal, now);
  if ('problem' in due) return due;
  const s = slugOf(slug);
  if ('problem' in s) return s;
  return {
    body: {
      challenge: target.challengeId,
      problem: target.problemId,
      dueAt: due.dueAt,
      ...s,
      ...(collateralMicro === undefined ? {} : { collateralMicro: collateralMicro.toString() }),
    },
  };
}

/** What `POST /markets` refusing means, to a person. Codes not here show the API's own message. */
export const CREATE_MESSAGES: Record<string, string> = {
  insufficient_balance:
    'Your balance is below the collateral. Lower it with the slider, or trade until you have enough.',
  invalid_collateral: 'The collateral is outside what a market may have. Move the slider and try again.',
  market_gift_unavailable: 'The market gift is no longer available. You paid no collateral.',
  market_exists: 'A market on this statement with this due date already exists. Pick another due date.',
  challenge_solved: 'This statement is already proved: a submission on it passed, so it takes no new markets.',
  slug_taken: 'That slug is taken. Pick another, or leave it empty.',
  invalid_due_date: 'The due date must be in the future. Pick a later one.',
  verifier_not_ready: 'The verifier is being prepared. Try again in a few minutes.',
  repository_unreachable: 'The repository could not be reached. It must be public on github.com.',
  commit_not_found: 'That commit is not in the repository.',
  submodules_not_supported:
    'The repository has a submodule, and its files aren’t copied. Add them to the repository, or require that repository as a dependency.',
  repository_too_large: 'The repository is too large: at most 100 MB as a git bundle.',
  snapshots_busy: 'Many repositories are being copied right now. Try again in a minute.',
  too_many_snapshots: 'You have too many repositories being copied. Wait for one to finish.',
  quota_exhausted: 'Your verification quota is used up, and the verifier must check the statement first.',
  unauthorized: 'You are signed out: your session has ended. Sign in again to open the market.',
  rate_limited: 'Too many requests. Wait a moment, then press Open market again.',
};

/** Why a pending market was not opened, to a person: its `reason`. Others show only the message. */
export const PENDING_FAILED: Record<string, string> = {
  ...CREATE_MESSAGES,
  challenge_invalid: 'the verifier can’t use this statement',
  challenge_not_checked: 'the check ended without a verdict; try again later',
  challenge_solved: 'a submission proving the statement passed meanwhile',
  invalid_due_date: 'the due date passed before the check ended',
  verifier_unusable: 'the verifier was blocked',
  verifier_deprecated: 'the verifier was deprecated meanwhile: a newer version takes new markets',
};

export type PendingStatus = 'checking' | 'opened' | 'failed' | 'cancelled';

export const PENDING_LABEL: Record<PendingStatus, string> = {
  checking: 'Checking the statement',
  opened: 'Open',
  failed: 'Not opened',
  cancelled: 'Cancelled',
};

/** A pending market as `GET /pending-markets/{id}` sends it. */
export interface PendingMarketJson {
  id: string;
  url: string;
  status: PendingStatus;
  reason: string | null;
  message: string | null;
  creator: string;
  challenge: { id: string; slug: string; title: string };
  verifier: { id: string; slug: string; name: string };
  problemId: string | null;
  dueAt: string;
  slug: string | null;
  collateralMicro: string;
  market: { id: string; slug: string; url: string } | null;
  createdAt: string;
  decidedAt: string | null;
}

/** Only the path of one of the site's absolute URLs, for client-side navigation. */
export function pathOf(url: string): string {
  try {
    const u = new URL(url, 'http://x');
    return u.pathname + u.search;
  } catch {
    return url;
  }
}
