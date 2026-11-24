/** The part of the Workers runtime module we use. */
declare module 'cloudflare:workers' {
  export const env: Record<string, unknown>;
  export class WorkerEntrypoint<Env = Record<string, unknown>> {
    readonly env: Env;
    readonly ctx: { waitUntil(work: Promise<unknown>): void };
  }
}
