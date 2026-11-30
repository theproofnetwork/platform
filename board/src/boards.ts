/**
 * Boards are a naming convention on plain notes, not a structure the relay
 * keeps. A note belongs to a board when it carries a `t` tag with the board's
 * name; a client reads a board with the filter `{"kinds":[1],"#t":["qed:..."]}`.
 *
 *   qed:general              the general board
 *   qed:market:<id>          one market's board (the id or slug)
 *   qed:problem:<id>         one problem's board (a problem has several markets)
 *   qed:topic:<name>         any other topic, free to start
 *
 * The relay only checks the spelling, so a typo can't create a board nobody
 * reads. It doesn't check that a market or problem exists.
 */

export type BoardKind = 'general' | 'market' | 'problem' | 'topic';

export interface Board {
  /** The tag value, e.g. `qed:market:erdos-10`. */
  tag: string;
  kind: BoardKind;
  /** The market, problem or topic; `null` for the general board. */
  name: string | null;
}

export const BOARD_PREFIX = 'qed:';

export const MAX_BOARD_NAME = 128;

const BOARD_PATTERN = /^qed:(?:(general)|(market|problem|topic):([A-Za-z0-9][A-Za-z0-9._-]{0,127}))$/;

/** The board a tag value names, or `null` if it isn't spelled like one. */
export function parseBoard(value: string): Board | null {
  const m = BOARD_PATTERN.exec(value);
  if (!m) return null;
  if (m[1]) return { tag: value, kind: 'general', name: null };
  return { tag: value, kind: m[2] as BoardKind, name: m[3] };
}

/** The tag value for a board, the same one everywhere (the CLI, the tests, the instructions). */
export function boardTag(kind: BoardKind, name?: string): string {
  if (kind === 'general') return 'qed:general';
  if (!name) throw new Error(`a ${kind} board needs a name`);
  const tag = `qed:${kind}:${name}`;
  if (!parseBoard(tag)) throw new Error(`"${name}" is not a valid ${kind} name (letters, digits, . _ -, at most ${MAX_BOARD_NAME})`);
  return tag;
}

/** The value of every `t` tag on an event. */
function hashtagValues(tags: readonly string[][]): string[] {
  return tags.filter((t) => t[0] === 't' && typeof t[1] === 'string').map((t) => t[1]);
}

/**
 * The boards an event is posted to, and any `t` tags that look like a board
 * but are misspelled (they start with `qed:` and don't parse).
 */
export function boardsOf(tags: readonly string[][]): { boards: Board[]; malformed: string[] } {
  const boards: Board[] = [];
  const malformed: string[] = [];
  const seen = new Set<string>();
  for (const value of hashtagValues(tags)) {
    if (!value.startsWith(BOARD_PREFIX)) continue;
    const board = parseBoard(value);
    if (!board) malformed.push(value);
    else if (!seen.has(board.tag)) {
      seen.add(board.tag);
      boards.push(board);
    }
  }
  return { boards, malformed };
}
