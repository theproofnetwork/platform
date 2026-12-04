import { displayNameProblem, PLATFORM_HANDLE } from './names';

/**
 * What a handle is (#360), in one place for the server and the forms. Pure and client-safe.
 *
 * A handle is the part after `@`: lower-case letters and digits, with single hyphens between them, 3 to 30
 * characters (what `handleFrom` has always made from a name, apart from its minimum). Handles are compared lower-cased:
 * every handle is stored lower-case, so `accounts.handle` is already the normal form and its unique index is already
 * a case-insensitive one. Anything someone types goes through `normaliseHandle` first.
 */

export const HANDLE_MIN = 3;
export const HANDLE_MAX = 30;

/** The shape of a handle someone chooses. (Older handles may differ, e.g. a double hyphen; they stay as they are.) */
const HANDLE_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * What a typed handle is compared and stored as: trimmed, a leading `@` dropped (people type it), lower-cased.
 * NFKC first, so a full-width `ａｄａ` is the handle it looks like instead of a different, look-alike string.
 */
export function normaliseHandle(raw: string): string {
  return raw.normalize('NFKC').trim().replace(/^@/, '').toLowerCase();
}

/**
 * Words nobody may take as a handle: the house's and platform's own, names that read as an office, and the
 * prefixes of handles the platform makes itself (`deleted-…` for a deleted account, `former-…` for a handle moved
 * out of the platform account's way, `trader-…` for an account without a name yet).
 */
const RESERVED = new Set([
  'house',
  'treasury',
  'admin',
  'administrator',
  'moderator',
  'mod',
  'staff',
  'team',
  'support',
  'help',
  'security',
  'abuse',
  'official',
  'system',
  'root',
  'null',
  'undefined',
  'anonymous',
  'deleted',
  'everyone',
  'all',
  'here',
  'api',
  'www',
  'me',
  'you',
  PLATFORM_HANDLE,
]);
const RESERVED_PREFIXES = ['deleted-', 'former-', 'trader-'];

/** Why a handle's shape is refused (length, characters), or null. `handle` is already normalised. */
export function handleShapeProblem(handle: string): string | null {
  if (handle.length < HANDLE_MIN || handle.length > HANDLE_MAX) {
    return `a handle has ${HANDLE_MIN} to ${HANDLE_MAX} characters`;
  }
  if (!HANDLE_SHAPE.test(handle)) {
    return 'a handle is letters a–z and digits, with single hyphens between them';
  }
  return null;
}

/**
 * Whether a handle of the right shape is kept for the platform: a word from the list above, one that starts with
 * a prefix the platform makes handles with, or one that spells the platform's name in look-alikes (#78). It is told
 * to people as "taken", like a handle someone holds: what is kept and what is held look the same from outside.
 */
export function isReservedHandle(handle: string): boolean {
  return (
    RESERVED.has(handle) || RESERVED_PREFIXES.some((p) => handle.startsWith(p)) || displayNameProblem(handle) !== null
  );
}

/**
 * Why a handle someone chose is refused, or null. The same for every place a handle is chosen (the first name, a
 * change from `/account`) and for the public check, so a form never says "free" for a handle the server will
 * refuse. It does not say whether the handle is taken: only the database knows (`server/handles.ts`).
 */
export function handleProblem(handle: string): string | null {
  return handleShapeProblem(handle) ?? (isReservedHandle(handle) ? 'that handle is taken' : null);
}

/**
 * A handle from a name: lower case, `a-z0-9-`, at most 30 characters, or
 * `trader` when the name gives fewer than 3 usable characters. Never from
 * the email: a handle is public, and an address's local part is often the
 * person's full name at their institution.
 */
export function handleFrom(name: string | null | undefined): string {
  const fromName = (name ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, HANDLE_MAX)
    .replace(/-+$/, '');
  const base = fromName.length >= HANDLE_MIN ? fromName : 'trader';
  // Neither the house's nor the platform's (#78): those are kept for the accounts they name.
  return base === 'house' || base === PLATFORM_HANDLE ? `${base}-trader` : base;
}

/** The days a handle can be changed again after a change, and how long the old one is kept for its person (#360). */
export const HANDLE_COOLDOWN_DAYS = 30;
export const HANDLE_RESERVED_DAYS = 90;
