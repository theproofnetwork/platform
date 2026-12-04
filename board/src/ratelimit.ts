/**
 * A sliding window: at most `limit` in the last `windowMs`, per key. A hit
 * normally counts 1 (events per minute); it can count more (bytes per day).
 * In memory, so a restart forgets it; that only ever lets a burst through
 * once, and the registry's per-account key cap bounds the rest.
 */
export class SlidingWindow {
  private readonly hits = new Map<string, Array<{ at: number; weight: number }>>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  private recent(key: string, now: number): Array<{ at: number; weight: number }> {
    const since = now - this.windowMs;
    return (this.hits.get(key) ?? []).filter((h) => h.at > since);
  }

  private used(entries: Array<{ at: number; weight: number }>): number {
    let sum = 0;
    for (const h of entries) sum += h.weight;
    return sum;
  }

  /** Counts a hit of `weight` for `key` at `now` (ms). `false` means the limit is used up and nothing was counted. */
  hit(key: string, now: number, weight = 1): boolean {
    if (this.limit <= 0) return false;
    const recent = this.recent(key, now);
    if (this.used(recent) + weight > this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push({ at: now, weight });
    this.hits.set(key, recent);
    return true;
  }

  /** Whether a hit of `weight` would be refused, without counting it. */
  wouldRefuse(key: string, now: number, weight = 1): boolean {
    if (this.limit <= 0) return true;
    return this.used(this.recent(key, now)) + weight > this.limit;
  }

  /** Drops keys with no hits in the window, so memory follows the number of recent writers. */
  prune(now: number): void {
    const since = now - this.windowMs;
    for (const [key, entries] of this.hits) {
      if (entries.every((h) => h.at <= since)) this.hits.delete(key);
    }
  }
}
