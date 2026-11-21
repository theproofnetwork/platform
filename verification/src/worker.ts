/**
 * The loop that keeps F-005 moving: once at start it picks up runs that were
 * in progress before a restart (F-005-AC7), then it ticks at a fixed interval.
 * Ticks never overlap; an error in one tick is reported and the next tick
 * tries again.
 */
import type { VerificationService } from './service.ts';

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

export function startWorker(service: VerificationService, options: WorkerOptions): Worker {
  const onError = options.onError ?? ((error: unknown) => console.error('[verification worker]', error));
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: Promise<void> = Promise.resolve();

  const schedule = () => {
    if (!stopped) timer = setTimeout(run, options.intervalMs);
  };
  const run = () => {
    current = service
      .tick()
      .then(() => undefined, onError)
      .finally(schedule);
  };

  const started = service.recover().then(
    () => undefined,
    (error: unknown) => onError(error),
  );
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
