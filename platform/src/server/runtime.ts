import { after } from 'next/server';
import { cacheForRequest } from 'vinext/cache';

/**
 * What differs between Cloudflare Workers and Node (scripts, tests). The only
 * module that imports vinext, so changing the framework stays cheap.
 */
export function onWorkers(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
}

/**
 * A value made once per request on Workers, once per process in Node. Workers
 * cancels a request that uses another request's connection, so nothing that
 * holds one (the pool, Better Auth) may outlive its request.
 */
export function scoped<T>(factory: () => T, workers: () => boolean = onWorkers): () => T {
  const perRequest = cacheForRequest(factory);
  let made: { value: T } | undefined;
  return () => (workers() ? perRequest() : (made ??= { value: factory() }).value);
}

/** Lets work finish after the response: Workers cancels it otherwise. Errors are logged, never thrown. */
export function background(what: string, work: () => Promise<unknown>): void {
  const done = Promise.resolve()
    .then(work)
    .catch((err: unknown) => console.error(`[${what}] failed`, err));
  try {
    after(() => done);
  } catch {
    // Not in a request (a script, a test): the process outlives the work.
  }
}
