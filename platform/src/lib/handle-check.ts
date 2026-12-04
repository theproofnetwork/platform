import { handleShapeProblem, normaliseHandle } from './handles';

/**
 * What the handle field under a form says while a person types (#360), as a pure function of what is typed and what
 * `GET /handles/{handle}` last answered. The form never decides: the server refuses what it refuses (and can still lose
 * a race for a handle that was free a second ago). This only tells the person early.
 */

/** The answer of `GET /handles/{handle}`. */
export interface HandleAnswer {
  handle: string;
  status: 'free' | 'taken' | 'invalid';
  problem: string | null;
}

export type HandleFeedback =
  | { kind: 'none'; text: '' }
  /** Typed, and the answer for it is on its way (or the person is still typing). */
  | { kind: 'checking'; text: string }
  | { kind: 'free'; text: string }
  | { kind: 'taken'; text: string }
  | { kind: 'invalid'; text: string }
  /** The handle the account has already. */
  | { kind: 'same'; text: string }
  /** The check could not be made: the form may still be sent, and the server decides. */
  | { kind: 'error'; text: string };

/**
 * `typed` is what is in the field, `current` the account's handle if it has one (a change, not a first choice),
 * `answer` the newest answer received, `failed` whether the last check did not go through.
 */
export function handleFeedback(
  typed: string,
  current: string | null,
  answer: HandleAnswer | null,
  failed: boolean,
): HandleFeedback {
  const handle = normaliseHandle(typed);
  if (!handle) return { kind: 'none', text: '' };
  if (current !== null && handle === current) return { kind: 'same', text: 'This is your handle now.' };
  // Said at once, from the same rules as the server's, before anything is sent.
  const shape = handleShapeProblem(handle);
  if (shape) return { kind: 'invalid', text: `${shape[0].toUpperCase()}${shape.slice(1)}.` };
  if (answer?.handle === handle) {
    if (answer.status === 'free') return { kind: 'free', text: `@${handle} is free.` };
    if (answer.status === 'taken') return { kind: 'taken', text: `@${handle} is taken. Try another.` };
    return { kind: 'invalid', text: `${answer.problem ?? 'That is not a handle'}.` };
  }
  if (failed) return { kind: 'error', text: 'Could not check it just now. It is checked again when you send.' };
  return { kind: 'checking', text: 'Checking…' };
}

/** Whether the form should refuse to send what is typed: only what is known to be wrong. */
export const blocksSending = (f: HandleFeedback) => f.kind === 'taken' || f.kind === 'invalid' || f.kind === 'same';

/** How long the field waits after the last keystroke before asking the server. */
export const HANDLE_CHECK_DEBOUNCE_MS = 400;
