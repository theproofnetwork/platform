'use client';

import { analyticsErrorMessage } from '@/lib/analytics';

/**
 * Browser errors as Umami custom events named `error`, in the same website as
 * the page views (`components/Analytics.tsx`). Umami attaches the page's URL,
 * already cleaned by the before-send hook; the event's own data is only the
 * kind and a cleaned message (`analyticsErrorMessage`).
 *
 * Errors before the tracker has loaded wait in a queue; nothing is sent when
 * analytics is off. At most `PER_PAGE_LOAD` distinct messages per page load,
 * so a loop that throws can't flood the analytics.
 */

export type ErrorKind = 'error' | 'rejection' | 'render';

type Umami = { track(name: string, data: Record<string, string>): void };

const PER_PAGE_LOAD = 10;
const seen = new Set<string>();
let queue: Record<string, string>[] = [];
let waiting = false;

function umami(): Umami | undefined {
  return (window as unknown as { umami?: Umami }).umami;
}

function flush(): void {
  const tracker = umami();
  if (!tracker) return;
  for (const data of queue) tracker.track('error', data);
  queue = [];
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

export function reportError(error: unknown, kind: ErrorKind, digest?: string): void {
  if (typeof window === 'undefined') return;
  const message = analyticsErrorMessage(messageOf(error), window.location.origin);
  const key = `${kind}:${message}`;
  if (seen.has(key) || seen.size >= PER_PAGE_LOAD) return;
  seen.add(key);
  queue.push(digest ? { kind, message, digest } : { kind, message });
  if (umami()) return flush();
  if (waiting) return;
  // The tracker loads deferred: try again for a while, then give up quietly.
  waiting = true;
  let tries = 0;
  const timer = window.setInterval(() => {
    tries += 1;
    if (umami() || tries >= 20) {
      window.clearInterval(timer);
      waiting = false;
      flush();
    }
  }, 500);
}
