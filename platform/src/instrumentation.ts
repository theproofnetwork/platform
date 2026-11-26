/**
 * Server errors, one JSON line each, so they can be found and counted in
 * Workers Logs (the Worker has `observability` on, `cloudflare.config.ts`):
 * filter on `event = request_error`. vinext also logs the error itself with its
 * stack, as `next start` does; this line adds what to search by. The path is
 * logged without its query, which can carry tokens. `digest` is what the
 * error page shows the visitor (`app/error.tsx`).
 */

type RequestInfo = { path: string; method: string };
type ErrorContext = { routePath?: string; routeType?: string; routerKind?: string };

export function register(): void {}

export function onRequestError(error: unknown, request: RequestInfo, context: ErrorContext): void {
  const err = error instanceof Error ? (error as Error & { digest?: string }) : undefined;
  console.error(
    JSON.stringify({
      event: 'request_error',
      method: request.method,
      path: request.path.split('?')[0],
      route: context.routePath,
      routeType: context.routeType,
      digest: err?.digest,
      name: err?.name,
      message: err ? err.message : String(error),
    }),
  );
}
