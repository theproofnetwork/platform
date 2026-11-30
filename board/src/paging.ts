/**
 * Reading every note on a relay, a page at a time. A relay cuts one request at
 * its own maximum, so the way to read more is to ask again for older notes
 * (`until` the oldest second seen). Shared by the command line and the web
 * page, which differ only in how they ask the relay (`query`). Browser-safe.
 */

export interface PagedEvent {
  id: string;
  created_at: number;
}

export interface PageOptions {
  /** Only notes on this board (a `qed:` tag). */
  board?: string;
  /** Stop after this many notes. */
  maxNotes?: number;
  /** Notes asked for per request (the relay may give fewer). */
  pageSize?: number;
  /** Only notes at or before this time (Unix seconds): where to start reading. */
  until?: number;
}

export interface PageResult<T extends PagedEvent> {
  /** Newest first. */
  notes: T[];
  /** Whether the oldest note was reached. When `false` the count is a lower bound. */
  complete: boolean;
}

/**
 * Notes that share a second with a page boundary are asked for twice and kept
 * once. If more than a page of notes share one second, the walk cannot move on:
 * it says so (`complete: false`) instead of looping.
 */
export async function collectPages<T extends PagedEvent>(
  query: (filter: Record<string, unknown>) => Promise<T[]>,
  options: PageOptions = {},
  pageLimit = 500,
): Promise<PageResult<T>> {
  const maxNotes = options.maxNotes ?? 50_000;
  const pageSize = Math.max(1, Math.min(options.pageSize ?? pageLimit, pageLimit));
  const byId = new Map<string, T>();
  const newestFirst = (): T[] => [...byId.values()].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  let until = options.until;
  for (;;) {
    const filter: Record<string, unknown> = {
      kinds: [1],
      limit: pageSize,
      ...(options.board ? { '#t': [options.board] } : {}),
      ...(until !== undefined ? { until } : {}),
    };
    const page = await query(filter);
    const before = byId.size;
    for (const note of page) byId.set(note.id, note);
    if (page.length === 0) return { notes: newestFirst(), complete: true };
    if (byId.size >= maxNotes) return { notes: newestFirst().slice(0, maxNotes), complete: false };
    // A short page is the end. A page with nothing new means more than a page of notes share one second.
    if (page.length < pageSize) return { notes: newestFirst(), complete: true };
    if (byId.size === before) return { notes: newestFirst(), complete: false };
    until = Math.min(...page.map((n) => n.created_at));
  }
}
