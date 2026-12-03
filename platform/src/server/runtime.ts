import { AsyncLocalStorage } from 'node:async_hooks';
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

/** What Workers gives an invocation to keep it alive for work it leaves running. */
export interface Lifetime {
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * The invocation without a request that runs now (a cron, an RPC): `invocation`. On `globalThis`, as vinext
 * keeps its own, so that every copy of this module sees the same one.
 */
const invocations = ((globalThis as Record<symbol, unknown>)[Symbol.for('proofexchange.invocation')] ??=
  new AsyncLocalStorage<Lifetime>()) as AsyncLocalStorage<Lifetime>;

/**
 * Runs `fn` as an invocation of Workers that has no request (a cron or an RPC, `worker.ts`): what it leaves to
 * `background` is handed to `lifetime.waitUntil`, so it isn't cancelled when `fn` returns. A wake left to run on its
 * own was cancelled in the middle of starting a machine (#305).
 */
export function invocation<T>(lifetime: Lifetime, fn: () => T): T {
  return invocations.run(lifetime, fn);
}

/** Lets work finish after the response: Workers cancels it otherwise. Errors are logged, never thrown. */
export function background(what: string, work: () => Promise<unknown>): void {
  const done = Promise.resolve()
    .then(work)
    .catch((err: unknown) => console.error(`[${what}] failed`, err));
  try {
    after(() => done);
  } catch {
    // Not in a request: in a cron or an RPC (`invocation`), it keeps the invocation alive. Elsewhere (a script, a
    // test) the process outlives the work.
    invocations.getStore()?.waitUntil(done);
  }
}
