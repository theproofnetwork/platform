/**
 * What a signed-out visitor started, kept through sign-in (#92, #140's
 * review), so the page they come back to has it filled in again. Nothing
 * kept here is ever done by itself: it fills a form, and the person sends it.
 *
 * - Forms (a comment, a submission's repository and commit, a new market)
 *   are kept in this browser's `localStorage`, not in the address, by page,
 *   for a day: a mailed sign-in link opens in another tab of the same
 *   browser. Each is checked again when read, as anything in storage could
 *   have been written by anyone with this browser, and is size-capped.
 * - Small things (the trade box's stake, follow) ride in the address that
 *   sign-in returns to (`SignInLink`'s `params`), and the page takes them off
 *   it once read (`takeParam`).
 */
import type { Fields } from './contract/parameters';
import { MAX_COMMENT_LENGTH } from './comment-limits';
import { MARKET_SLUG } from './paths';
import type { FieldInput } from './submissions';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** How long a draft waits for its sign-in. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** The most a draft takes in storage, as JSON: a description's 20,000 and the rest. */
export const DRAFT_MAX_CHARS = 30_000;

const PREFIX = 'qed:draft:';

function storage(): Store | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Keep `data` under `key` until it is taken; too large, or no storage, and it isn't kept. */
export function saveDraft(key: string, data: unknown, store: Store | null = storage(), now = Date.now()): boolean {
  if (!store) return false;
  try {
    const json = JSON.stringify({ at: now, data });
    if (json.length > DRAFT_MAX_CHARS) return false;
    store.setItem(PREFIX + key, json);
    return true;
  } catch {
    return false;
  }
}

/** The draft under `key`, if there is one, it is younger than a day and `check` takes it; it is gone either way. */
export function takeDraft<T>(
  key: string,
  check: (data: unknown) => T | null,
  store: Store | null = storage(),
  now = Date.now(),
): T | null {
  if (!store) return null;
  let raw: string | null = null;
  try {
    raw = store.getItem(PREFIX + key);
    if (raw !== null) store.removeItem(PREFIX + key);
  } catch {
    return null;
  }
  if (raw === null || raw.length > DRAFT_MAX_CHARS) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.at !== 'number') return null;
    if (parsed.at > now || now - parsed.at > DRAFT_TTL_MS) return null;
    return check(parsed.data);
  } catch {
    return null;
  }
}

/** Drop the draft under `key`: after the form it filled was sent. */
export function clearDraft(key: string, store: Store | null = storage()): void {
  try {
    store?.removeItem(PREFIX + key);
  } catch {
    /* nothing kept */
  }
}

/**
 * The value of `name` in this page's address, taken off it (so a reload
 * doesn't offer it again). On the server, or without one, `null`.
 */
export function takeParam(name: string): string | null {
  if (typeof window === 'undefined') return null;
  const url = new URL(window.location.href);
  const value = url.searchParams.get(name);
  if (value === null) return null;
  url.searchParams.delete(name);
  window.history.replaceState(window.history.state, '', url);
  return value;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function str(x: unknown, max: number): string | null {
  return typeof x === 'string' && x.length <= max ? x : null;
}

/** A GitHub repository as the forms take it: its URL, or a commit or tree link in it. */
const REPO = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\/(commit|tree)\/[0-9a-fA-F]{40}(\/\S*)?)?\/?$/;
const COMMIT = /^[0-9a-fA-F]{40}$/;
const DUE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

function repoOf(x: unknown): string {
  const s = str(x, 500)?.trim() ?? '';
  return REPO.test(s) ? s : '';
}

function commitOf(x: unknown): string {
  const s = str(x, 40)?.trim() ?? '';
  return COMMIT.test(s) ? s : '';
}

// ---- A comment ------------------------------------------------------------

export const commentKey = (problemId: string) => `comment:${problemId}`;

/** A kept comment: its text, if it is text within the comment limit and not blank. */
export function commentDraft(data: unknown): string | null {
  if (!isRecord(data)) return null;
  const body = str(data.body, MAX_COMMENT_LENGTH);
  return body && body.trim() ? body : null;
}

// ---- A submission ---------------------------------------------------------

export const submitKey = (problemId: string) => `submit:${problemId}`;

/** A kept submission form: a GitHub repository and a full commit hash, each dropped if it isn't one. */
export function submitDraft(data: unknown): { repo: string; commit: string; method?: string } | null {
  if (!isRecord(data)) return null;
  const repo = repoOf(data.repo);
  const commit = commitOf(data.commit);
  const method =
    typeof data.method === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(data.method) ? data.method : undefined;
  return repo || commit ? { repo, commit, ...(method && { method }) } : null;
}

// ---- A new market ---------------------------------------------------------

export const createKey = 'create:new';
export const anotherKey = (problemId: string) => `create:another:${problemId}`;

export interface CreateDraft {
  verifier: string;
  title: string;
  description: string;
  repo: string;
  commit: string;
  inputs: Record<string, FieldInput>;
  due: string;
  slug: string;
}

/** A verifier field's value as the form holds it, or `undefined` if it isn't one. */
function inputOf(x: unknown): FieldInput | undefined {
  if (typeof x === 'boolean') return x;
  if (typeof x === 'string') return x.length <= 10_000 ? x : undefined;
  if (Array.isArray(x) && x.length <= 100 && x.every((v) => typeof v === 'string' && v.length <= 500)) {
    return x as string[];
  }
  return undefined;
}

/**
 * A kept "open a market" form, checked field by field: the verifier must be
 * one of `verifiers` (by slug, else the draft is dropped), and its fields'
 * values only for fields that verifier has. A field that isn't what the form
 * takes comes back empty; the form and the API check the rest as when typed.
 */
export function createDraft(data: unknown, verifiers: { slug: string; fields: Fields }[]): CreateDraft | null {
  if (!isRecord(data)) return null;
  const verifier = verifiers.find((v) => v.slug === data.verifier);
  if (!verifier) return null;
  const inputs: Record<string, FieldInput> = {};
  if (isRecord(data.inputs)) {
    for (const name of Object.keys(verifier.fields)) {
      const v = Object.prototype.hasOwnProperty.call(data.inputs, name) ? inputOf(data.inputs[name]) : undefined;
      if (v !== undefined) inputs[name] = v;
    }
  }
  const due = str(data.due, 19) ?? '';
  const slug = str(data.slug, 60) ?? '';
  return {
    verifier: verifier.slug,
    title: str(data.title, 300) ?? '',
    description: str(data.description, 20_000) ?? '',
    repo: repoOf(data.repo),
    commit: commitOf(data.commit),
    inputs,
    due: DUE.test(due) ? due : '',
    slug: MARKET_SLUG.test(slug) ? slug : '',
  };
}

/** A kept "another due date" form: the statement (one of `challengeIds`), the due date and slug. */
export function anotherDraft(
  data: unknown,
  challengeIds: string[],
): { challengeId: string; due: string; slug: string } | null {
  if (!isRecord(data) || typeof data.challengeId !== 'string' || !challengeIds.includes(data.challengeId)) return null;
  const due = str(data.due, 19) ?? '';
  const slug = str(data.slug, 60) ?? '';
  return { challengeId: data.challengeId, due: DUE.test(due) ? due : '', slug: MARKET_SLUG.test(slug) ? slug : '' };
}
