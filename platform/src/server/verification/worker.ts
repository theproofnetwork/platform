import type { Verification } from './service';

/**
 * Keeps F-005 moving: once at start it picks up the runs that were in flight
 * before a restart (F-005-AC7), then it ticks at a fixed interval. Ticks
 * never overlap; an error in one tick is reported and the next one tries again.
 */

export interface WorkerOptions {
  intervalMs: number;
  onError?: (error: unknown) => void;
}

export interface Worker {
  /** Resolves once the startup recovery is done. */
  readonly started: Promise<void>;
  /** Stops ticking; resolves when a tick in progress has finished. */
  stop(): Promise<void>;
}

export function startWorker(verification: Verification, options: WorkerOptions): Worker {
  const onError =
    options.onError ??
    ((error: unknown) =>
      console.error(JSON.stringify({ level: 'error', msg: 'verification tick failed', error: String(error) })));
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: Promise<void> = Promise.resolve();

  const schedule = () => {
    if (!stopped) timer = setTimeout(run, options.intervalMs);
  };
  const run = () => {
    current = verification
      .tick()
      .then(() => undefined, onError)
      .finally(schedule);
  };

  const started = verification.recover().then(() => undefined, onError);
  current = started.then(run);

  return {
    started,
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await current;
    },
  };
}
