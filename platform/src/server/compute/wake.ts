import { background } from '../runtime';

/**
 * Tells the verification Worker that something waits for a machine, so that it
 * starts one at once. Best effort: it looks every minute anyway.
 */
let waker: (() => Promise<unknown>) | null = null;

/** Set where there is something to tell (`worker.ts`). */
export function setWaker(wake: (() => Promise<unknown>) | null): void {
  waker = wake;
}

/** After the transaction that queued it: what isn't committed isn't seen. */
export function wakeMachines(): void {
  const wake = waker;
  if (wake) background('wake', wake);
}
