/** The part of the Workers runtime module we use. */
declare module 'cloudflare:workers' {
  export const env: Record<string, unknown>;
  export class WorkerEntrypoint {}
}
