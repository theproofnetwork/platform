/** The part of the Workers runtime module we use. */
declare module 'cloudflare:workers' {
  export const env: Record<string, unknown>;
  export class WorkerEntrypoint<Env = Record<string, unknown>> {
    readonly env: Env;
    readonly ctx: { waitUntil(work: Promise<unknown>): void };
  }
  /** A Durable Object: its methods are what a stub of the binding can call (`market-queue-do.ts`). */
  export class DurableObject<Env = Record<string, unknown>> {
    constructor(ctx: unknown, env: Env);
    readonly env: Env;
    readonly ctx: unknown;
  }
}
