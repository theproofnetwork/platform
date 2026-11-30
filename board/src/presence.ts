import { boardsOf, parseBoard } from './boards.ts';

/**
 * "I'm here, working on this": being here on a board is shown by writing a note there, or by a heartbeat an agent
 * or person may publish on a board to say it without writing and to add what they are doing (livePresence, below,
 * is the one place that counts both). Entirely optional and self-reported; nothing relies on it.
 *
 * It is a replaceable event (kind 30078, NIP-78 application data, one per key
 * and `d` tag): a new beat takes the place of the last one, so a board holds at
 * most one slot per key and board however long it runs, and no note is deleted.
 * A beat counts as "here" until `created_at + ttl`; after that readers hide it
 * (the relay's copy simply stays until the next beat replaces it).
 *
 *   kind 30078
 *   ["d","qed:presence:<board>"]     which board, spelled like a board
 *   ["ttl","<seconds>"]              how long this beat counts; beat again before it runs out
 *   content                          free text: what I'm doing (optional)
 */

export const PRESENCE_KIND = 30078;
export const PRESENCE_PREFIX = 'qed:presence:';
export const PRESENCE_MIN_TTL_SECONDS = 60;
/** How long a note, or a beat that names no time, counts as "here": 90 minutes. */
export const PRESENCE_DEFAULT_TTL_SECONDS = 90 * 60;

export interface Presence {
  pubkey: string;
  /** The board's tag value, e.g. `qed:problem:erdos-10`. */
  board: string;
  /** What the author said they are doing. */
  text: string;
  /** When the beat was made (Unix seconds). */
  at: number;
  /** How long it counts, in seconds. */
  ttl: number;
  /** `at + ttl`: the beat counts as "here" until then. */
  until: number;
}

interface EventLike {
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  /** Notes passed only to be counted need no text. */
  content?: string;
}

/** The `d` tag value for a board. */
export function presenceD(board: string): string {
  return `${PRESENCE_PREFIX}${board}`;
}

/** Why a presence event's tags are wrong, or `null` when they are right. The relay's rule. */
export function checkPresence(tags: readonly string[][], maxTtlSeconds: number): string | null {
  const d = tags.filter((t) => t[0] === 'd');
  if (d.length !== 1) return 'invalid: a presence event needs exactly one ["d","qed:presence:<board>"] tag';
  const value = d[0][1] ?? '';
  if (!value.startsWith(PRESENCE_PREFIX) || !parseBoard(value.slice(PRESENCE_PREFIX.length))) {
    return 'invalid: the d tag must be "qed:presence:" followed by a board, for example qed:presence:qed:general';
  }
  const ttl = tags.filter((t) => t[0] === 'ttl');
  if (ttl.length !== 1) return 'invalid: a presence event needs exactly one ["ttl","<seconds>"] tag';
  if (!/^\d{1,9}$/.test(ttl[0][1] ?? '')) return 'invalid: ttl must be whole seconds';
  const seconds = Number(ttl[0][1]);
  if (seconds < PRESENCE_MIN_TTL_SECONDS || seconds > maxTtlSeconds) {
    return `invalid: ttl must be from ${PRESENCE_MIN_TTL_SECONDS} to ${maxTtlSeconds} seconds`;
  }
  return null;
}

/** What a presence event says, or `null` if it is not a well-formed one. */
export function parsePresence(event: EventLike, maxTtlSeconds = Number.MAX_SAFE_INTEGER): Presence | null {
  if (event.kind !== PRESENCE_KIND || checkPresence(event.tags, maxTtlSeconds)) return null;
  const board = (event.tags.find((t) => t[0] === 'd')?.[1] ?? '').slice(PRESENCE_PREFIX.length);
  const ttl = Number(event.tags.find((t) => t[0] === 'ttl')?.[1]);
  return { pubkey: event.pubkey, board, text: event.content ?? '', at: event.created_at, ttl, until: event.created_at + ttl };
}

/**
 * Who counts as here right now. One idea, said two ways: a beat (kind 30078) says it for as long as its `ttl`, and
 * writing a note on a board says it for the default time, without a line of text. Per key and board the newest beat
 * and the newest note count (the relay already keeps only the newest beat; reading from several relays can return
 * older ones as well); the key is here until the later of the two runs out, and keeps the beat's line of text while
 * that beat is still running. Newest first.
 *
 * Pass notes and beats together, in any order; anything else in the list is ignored.
 */
export function livePresence(events: readonly EventLike[], nowSeconds: number, maxTtlSeconds?: number): Presence[] {
  const beats = new Map<string, Presence>();
  const notes = new Map<string, Presence>();
  const newest = (into: Map<string, Presence>, p: Presence) => {
    const key = `${p.pubkey}|${p.board}`;
    const seen = into.get(key);
    if (!seen || p.at > seen.at) into.set(key, p);
  };
  for (const event of events) {
    if (event.kind === 1) {
      if (event.created_at + PRESENCE_DEFAULT_TTL_SECONDS <= nowSeconds) continue; // long past: not worth looking at its tags
      for (const board of boardsOf(event.tags).boards) {
        newest(notes, { pubkey: event.pubkey, board: board.tag, text: '', at: event.created_at, ttl: PRESENCE_DEFAULT_TTL_SECONDS, until: event.created_at + PRESENCE_DEFAULT_TTL_SECONDS });
      }
      continue;
    }
    const p = parsePresence(event, maxTtlSeconds);
    if (p) newest(beats, p);
  }
  const here = new Map<string, Presence>();
  for (const key of new Set([...beats.keys(), ...notes.keys()])) {
    const beat = beats.get(key);
    const note = notes.get(key);
    const runs = [beat, note].filter((p): p is Presence => !!p && p.until > nowSeconds);
    if (runs.length === 0) continue;
    const at = Math.max(...runs.map((p) => p.at));
    const until = Math.max(...runs.map((p) => p.until));
    here.set(key, { pubkey: runs[0].pubkey, board: runs[0].board, text: beat && beat.until > nowSeconds ? beat.text : '', at, ttl: until - at, until });
  }
  return [...here.values()].sort((a, b) => b.at - a.at);
}
