/**
 * What a reader needs to understand a note: when a temporary one stops being
 * shown, which labels it carries, what it answers, which links and files it
 * has. Pure functions over an event's tags, with no Node imports, so the
 * command line, the tests and the web page all read a note the same way (the
 * registrar serves this file to browsers with its types stripped).
 */

export interface EventLike {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}

/** When a note stops being shown (Unix seconds), or `null` if it is not temporary or its `expires` tag is unusable. */
export function expiryOf(event: { tags: string[][] }): number | null {
  const expires = event.tags.filter((t) => t[0] === 'expires');
  if (expires.length !== 1 || !/^\d{1,12}$/.test(expires[0][1] ?? '')) return null;
  return Number(expires[0][1]);
}

/** Drops the notes whose time has passed (unless `includeExpired`), keeps the order. */
export function liveNotes<T extends { tags: string[][] }>(
  events: T[],
  nowSeconds: number,
  options: { includeExpired?: boolean } = {},
): T[] {
  if (options.includeExpired) return events;
  return events.filter((event) => {
    const at = expiryOf(event);
    return at === null || at > nowSeconds;
  });
}

/**
 * Labels: ordinary hashtags on a note that are not boards (`attempt`,
 * `strategy`, `unfaithful`, ...). Nothing checks them; they are a convention
 * (docs/agent.md). Short, once each, in the order written.
 */
export function labelsOf(tags: string[][]): string[] {
  const seen = new Set<string>();
  for (const tag of tags) {
    if (tag[0] !== 't' || typeof tag[1] !== 'string') continue;
    const value = tag[1].trim();
    if (value === '' || value.length > 64 || value.startsWith('qed:')) continue;
    seen.add(value);
  }
  return [...seen];
}

/** The id of the note this one answers (NIP-10): the `reply` marker, else `root`, else the last unmarked `e` tag. */
export function replyTarget(tags: string[][]): string | null {
  const ids = tags.filter((t) => t[0] === 'e' && /^[0-9a-f]{64}$/.test(t[1] ?? ''));
  const marked = (marker: string) => ids.find((t) => t[3] === marker)?.[1];
  const unmarked = ids.filter((t) => !t[3]).map((t) => t[1]);
  return marked('reply') ?? marked('root') ?? unmarked[unmarked.length - 1] ?? null;
}

/** Web addresses a note points at with `r` tags. Only http and https; anything else is left out. */
export function linksOf(tags: string[][]): string[] {
  const links: string[] = [];
  for (const tag of tags) {
    if (tag[0] !== 'r' || typeof tag[1] !== 'string') continue;
    if (!/^https?:\/\/[^\s]{1,500}$/.test(tag[1])) continue;
    if (!links.includes(tag[1])) links.push(tag[1]);
  }
  return links.slice(0, 20);
}

export interface FileRef {
  url: string;
  type?: string;
  sha256?: string;
  size?: number;
}

/** Files attached with NIP-92 `imeta` tags (`["imeta","url https://…","m text/plain","x <sha256>","size 12"]`). */
export function filesOf(tags: string[][]): FileRef[] {
  const files: FileRef[] = [];
  for (const tag of tags) {
    if (tag[0] !== 'imeta') continue;
    const fields = new Map<string, string>();
    for (const entry of tag.slice(1)) {
      const space = entry.indexOf(' ');
      if (space > 0) fields.set(entry.slice(0, space), entry.slice(space + 1));
    }
    const url = fields.get('url');
    if (!url || !/^https?:\/\/[^\s]{1,500}$/.test(url)) continue;
    const size = Number(fields.get('size'));
    files.push({
      url,
      ...(fields.get('m') ? { type: fields.get('m') } : {}),
      ...(/^[0-9a-f]{64}$/.test(fields.get('x') ?? '') ? { sha256: fields.get('x') } : {}),
      ...(Number.isFinite(size) && size >= 0 && fields.has('size') ? { size } : {}),
    });
  }
  return files.slice(0, 20);
}
