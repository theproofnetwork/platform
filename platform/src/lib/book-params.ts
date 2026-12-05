import { BOOK_DEFAULTS, buildBook, type Book, type Level } from '@/lib/book';
import { anchorBook, type Anchor } from '@/lib/book-anchor';

/**
 * A book as text, for `markets.maker_params` (issue #219): the levels are computed once, when a market opens, and
 * stored as integers (`specs/market-maker.md` section 4, rule 2), so that a market is priced from what was stored and
 * never from floats computed again, which a change of runtime or of `lib/book.ts` could move by a micro-unit. Pure
 * and client-safe.
 *
 * Two forms are read. The one written now (version 2) is the recipe, a few small numbers: `{"v":2,"step":0.001,"top":0.99}`,
 * from which the levels are built again with `buildBook` when they are needed (a market is read by every list and
 * page, so what is stored with it stays small, about 40 bytes). The older one (version 1) is the levels themselves, written
 * out, about 20 kB: markets opened with it keep being priced from exactly those integers.
 *
 * Version 3 is the recipe of a market that moved from the LMSR to the book while it traded (`lib/book-anchor.ts`): the
 * recipe and where the book is anchored, the position and the cash at it as decimal strings,
 * `{"v":3,"step":0.001,"top":0.99,"at":"-1234567","cash":"615000"}`.
 *
 * The form of version 1 is JSON with decimal strings (a level's size and cost are `bigint`) and the cap of levels for one order as a
 * number: `{"v":1,"max":250,"up":[["577155","291463"],…],"down":[…]}`. `b` is not in it: it is `markets.b`, which the
 * book never changes (AGENTS.md invariant 4). The default book has 490 levels on each side, about 20 kB of text: it is
 * read with its market, not with each order, and an order writes none of it (the state of a book is `d` and `cash`).
 */

const VERSION = 1;
const RECIPE_VERSION = 2;
const ANCHORED_VERSION = 3;
/** More than any book this platform builds (490 levels a side): a stored text beyond it is not one of ours. */
const MAX_LEVELS = 1_000;

/** What a book is built from: the step between level boundaries, the last boundary above 50%, and, for a book that has one, the cap of levels for one order (none by default). */
export interface BookRecipe {
  step: number;
  top: number;
  max?: number;
}

export const DEFAULT_RECIPE: BookRecipe = {
  step: BOOK_DEFAULTS.step,
  top: BOOK_DEFAULTS.top,
};

/** The stored form of a book's recipe (version 2), what `open` stores. */
export function encodeRecipe(recipe: BookRecipe = DEFAULT_RECIPE): string {
  const max = recipe.max === undefined ? {} : { max: recipe.max };
  return JSON.stringify({ v: RECIPE_VERSION, step: recipe.step, top: recipe.top, ...max });
}

/** The stored form of a book that is anchored at a market's position (version 3, `lib/book-anchor.ts`). */
export function encodeAnchored(anchor: Anchor, recipe: BookRecipe = DEFAULT_RECIPE): string {
  const max = recipe.max === undefined ? {} : { max: recipe.max };
  return JSON.stringify({
    v: ANCHORED_VERSION,
    step: recipe.step,
    top: recipe.top,
    ...max,
    at: anchor.d.toString(),
    cash: anchor.cash.toString(),
  });
}

/** The stored form of a book's levels (version 1, written out). */
export function encodeBook(book: Book): string {
  const side = (levels: readonly Level[]) => levels.map((r) => [r.size.toString(), r.cost.toString()]);
  const max = book.maxLevels === undefined ? {} : { max: book.maxLevels };
  return JSON.stringify({ v: VERSION, ...max, up: side(book.up), down: side(book.down) });
}

const DIGITS = /^\d{1,18}$/;

function decodeSide(value: unknown, where: string): Level[] {
  if (!Array.isArray(value) || value.length > MAX_LEVELS)
    throw new RangeError(`book: ${where} is not a list of levels`);
  return value.map((entry, i) => {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      !DIGITS.test(String(entry[0])) ||
      !DIGITS.test(String(entry[1]))
    ) {
      throw new RangeError(`book: ${where} level ${i} is not a size and a cost`);
    }
    const size = BigInt(entry[0]);
    const cost = BigInt(entry[1]);
    // A level sells at least one micro-share, for at most 1 a share (a probability): the same rule `buildBook` keeps.
    if (size < 1n || cost > size)
      throw new RangeError(`book: ${where} level ${i} has a size of ${size} and a cost of ${cost}`);
    return { size, cost };
  });
}

/** The book stored in `text`, for a market of size `b`. Throws a `RangeError` for anything that is not what {@link encodeBook} writes. */
export function decodeBook(text: string, b: number): Book {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RangeError('book: the stored levels are not JSON');
  }
  const version = parsed && typeof parsed === 'object' ? (parsed as { v?: unknown }).v : undefined;
  if (version === RECIPE_VERSION || version === ANCHORED_VERSION) {
    const { step, top, max } = parsed as { step?: unknown; top?: unknown; max?: unknown };
    if (typeof step !== 'number' || typeof top !== 'number' || (max !== undefined && typeof max !== 'number')) {
      throw new RangeError('book: the stored recipe is not a step, a top and perhaps a cap');
    }
    // `buildBook` refuses a step, a top or a cap that is out of range, and a `b` too small for the step.
    const built = buildBook(b, { step, top, maxLevels: max });
    if (version === RECIPE_VERSION) return built;
    const { at, cash } = parsed as { at?: unknown; cash?: unknown };
    if (typeof at !== 'string' || !/^-?\d{1,18}$/.test(at) || typeof cash !== 'string' || !DIGITS.test(cash)) {
      throw new RangeError('book: the stored anchor is not a position and a cash');
    }
    // `anchorBook` refuses an anchor past the book, or one that would make a level that is not one.
    return anchorBook(built, { d: BigInt(at), cash: BigInt(cash) });
  }
  if (!parsed || typeof parsed !== 'object' || (parsed as { v?: unknown }).v !== VERSION) {
    throw new RangeError('book: the stored levels are of a version this server does not know');
  }
  const { up, down, max } = parsed as { up?: unknown; down?: unknown; max?: unknown };
  const levels = { up: decodeSide(up, 'up'), down: decodeSide(down, 'down') };
  if (max === undefined) return { b, ...levels };
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > MAX_LEVELS) {
    throw new RangeError('book: the stored cap of levels for one order is not a whole number from 1 to ' + MAX_LEVELS);
  }
  return { b, ...levels, maxLevels: max };
}
