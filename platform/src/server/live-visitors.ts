/**
 * How many people are on the site now (#372), read from Umami's realtime endpoint
 * (`GET {UMAMI_URL}/api/websites/{UMAMI_WEBSITE_ID}/active`). A number that is only ever a bonus: the stats API, the
 * /stats page and the bar show it when it is there and say nothing when it is not.
 *
 * - **Needs three settings**: `UMAMI_URL` and `UMAMI_WEBSITE_ID` (the same ones page analytics use) and a read-only
 *   API token as the secret `UMAMI_API_TOKEN`. Without any one of them the answer is `null`, not an error.
 * - **Never slow, never an error**: the call has a 1.5 second limit, and a refused, failed, slow or malformed answer
 *   is `null`.
 * - **Kept half a minute per isolate, `null` too**: a busy page must not be a request to Umami on every view, and a
 *   down Umami must not be asked again on every view. A Worker request may land on any isolate, so this holds each one
 *   to one call per half minute; it is why this is not part of `siteStats`, whose counts are kept a minute.
 * - **Nothing about a person**: Umami answers with one number.
 */

/** How long an answer, or a failure, is kept, in milliseconds. */
export const LIVE_VISITORS_TTL_MS = 30_000;

/** How long Umami is given to answer, in milliseconds. */
export const LIVE_VISITORS_TIMEOUT_MS = 1_500;

/** What a read needs: its settings, and the way to fetch, so a test can hand in both. */
export interface LiveVisitorsSource {
  url?: string;
  websiteId?: string;
  token?: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

/** The setting as a trimmed value, or `undefined` for none. */
const clean = (v: string | undefined): string | undefined => v?.trim() || undefined;

/**
 * The number as Umami sends it. Umami 2 answers `{ "visitors": 5 }`; the older answer was `[{ "x": 5 }]`. Anything
 * else, or a number that is not a whole count, is not a number.
 */
export function parseLiveVisitors(body: unknown): number | null {
  const n = Array.isArray(body)
    ? (body[0] as { x?: unknown } | undefined)?.x
    : body && typeof body === 'object'
      ? (body as { visitors?: unknown }).visitors
      : undefined;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null;
}

/** One read of the number, now: `null` when it is not configured, is refused, is slow, fails or is not a number. */
export async function readLiveVisitors(source: LiveVisitorsSource = {}): Promise<number | null> {
  const url = clean(source.url ?? process.env.UMAMI_URL)?.replace(/\/+$/, '');
  const websiteId = clean(source.websiteId ?? process.env.UMAMI_WEBSITE_ID);
  const token = clean(source.token ?? process.env.UMAMI_API_TOKEN);
  if (!url || !websiteId || !token) return null;
  const fetcher = source.fetcher ?? fetch;
  const limit = source.timeoutMs ?? LIVE_VISITORS_TIMEOUT_MS;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The limit is raced as well as passed on: a fetch that ignores its signal still stops being waited for.
    const answer = await Promise.race([
      fetcher(`${url}/api/websites/${encodeURIComponent(websiteId)}/active`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        signal: abort.signal,
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          abort.abort();
          resolve(null);
        }, limit);
      }),
    ]);
    if (!answer || !answer.ok) return null;
    return parseLiveVisitors(await answer.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

let kept: { at: number; value: Promise<number | null> } | null = null;

/** The number of people on the site now, at most {@link LIVE_VISITORS_TTL_MS} old; `null` when there is none to give. */
export function liveVisitors(nowMs: number = Date.now(), source: LiveVisitorsSource = {}): Promise<number | null> {
  if (kept && nowMs - kept.at < LIVE_VISITORS_TTL_MS) return kept.value;
  // `readLiveVisitors` never rejects, so what is kept is always an answer, a `null` included.
  const entry = { at: nowMs, value: readLiveVisitors(source) };
  kept = entry;
  return entry.value;
}

/** Forgets what was read: for tests. */
export function resetLiveVisitorsCache(): void {
  kept = null;
}
