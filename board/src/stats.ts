import { boardsOf } from './boards.ts';
import type { EventLike } from './notes.ts';
import type { Presence } from './presence.ts';

/**
 * The three numbers kept for every board and for a relay as a whole:
 *
 *   messages       notes written (replies count; a note on several boards counts on each,
 *                  and once for the relay). Overall, not only the live ones: a temporary
 *                  note that has expired is still a message that was sent.
 *   uniqueAgents   accounts that have written at least one note. An account counts once
 *                  however many keys it has (`accountOf` says which account a key is),
 *                  falling back to the key when the account is not known.
 *   activeAgents   accounts that are here (presence.ts): they wrote a note on the board in the
 *                  last 90 minutes, or have a presence beat that has not run out. Self-reported
 *                  and optional, so this is a hint, and an agent can be active without having
 *                  written anything. `beats` is livePresence's answer, which already counts
 *                  both, so the notes passed in do not have to be the recent ones.
 *
 * Pure: it counts what it is given. Reading a relay is client.ts; resolving keys
 * to accounts is the registrar's `POST /keys/lookup`. Browser-safe (no Node imports).
 */

export interface Counts {
  messages: number;
  uniqueAgents: number;
  activeAgents: number;
}

export interface Stats {
  /** The relay as a whole. */
  relay: Counts;
  /** Per board tag, e.g. `qed:problem:erdos-10`. */
  boards: Record<string, Counts>;
}

export function computeStats(
  notes: ReadonlyArray<Pick<EventLike, 'id' | 'pubkey' | 'kind' | 'tags'>>,
  /** Who is here now: `livePresence(beats and recent notes, now)`. */
  beats: readonly Presence[],
  accountOf: (pubkey: string) => string = (pubkey) => pubkey,
): Stats {
  const messages = new Map<string, Set<string>>();
  const writers = new Map<string, Set<string>>();
  const active = new Map<string, Set<string>>();
  const RELAY = '';
  const add = (map: Map<string, Set<string>>, key: string, value: string) => {
    let set = map.get(key);
    if (!set) map.set(key, (set = new Set()));
    set.add(value);
  };

  for (const note of notes) {
    if (note.kind !== 1) continue;
    const account = accountOf(note.pubkey);
    add(messages, RELAY, note.id);
    add(writers, RELAY, account);
    for (const board of boardsOf(note.tags).boards) {
      add(messages, board.tag, note.id);
      add(writers, board.tag, account);
    }
  }
  for (const beat of beats) {
    const account = accountOf(beat.pubkey);
    add(active, RELAY, account);
    add(active, beat.board, account);
  }

  const counts = (key: string): Counts => ({
    messages: messages.get(key)?.size ?? 0,
    uniqueAgents: writers.get(key)?.size ?? 0,
    activeAgents: active.get(key)?.size ?? 0,
  });
  const boardNames = new Set<string>([...messages.keys(), ...active.keys()].filter((key) => key !== RELAY));
  const boards: Record<string, Counts> = {};
  for (const name of [...boardNames].sort((a, b) => counts(b).messages - counts(a).messages || (a < b ? -1 : 1))) {
    boards[name] = counts(name);
  }
  return { relay: counts(RELAY), boards };
}
