/**
 * What the toolbar over a text box does to its text (issue #226, `components/MarkdownEditor.tsx`).
 *
 * Pure: it takes the text and the selection and returns the new text and the new selection, so every case is a
 * unit test. The markers are the ones `components/Markdown.tsx` renders (GFM and TeX through `remark-math`).
 * Each button is a toggle: pressed again on what it made, it takes the markers off.
 *
 * Choices made here, once:
 *   - Italic is `*x*`, not `_x_`: an underscore does not open emphasis inside a word (`snake_case_name`).
 *   - Display math is the block form, `$$` on lines of its own. A one-line `$$x$$` is drawn inline, by remark-math
 *     as by KaTeX, so it would not be display math at all. A block and a fenced code block may start straight under
 *     a paragraph, so they need no blank line round them.
 *   - Whitespace at the edges of a selection is left outside the markers: `** word **` is not bold.
 *   - After wrapping, the wrapped text stays selected, so the same button again takes the markers off, and another
 *     button can be stacked on it. With nothing selected the caret goes between the markers (or where the next
 *     keystroke belongs: a link's address, a block's empty line).
 *   - Not handled: bold, italic or inline math over a selection that holds a blank line. It is wrapped as one piece,
 *     which Markdown does not read as one (emphasis stops at a paragraph break); select a paragraph at a time.
 */

export type Format = 'bold' | 'italic' | 'code' | 'link' | 'quote' | 'bullets' | 'numbers' | 'math' | 'display-math';

/** The new text, and the selection (`start` to `end`, equal for a caret) to put in it. */
export interface Edit {
  text: string;
  start: number;
  end: number;
}

/** The key that goes with Ctrl (Cmd on a Mac) for a button: `Ctrl+B`, `Ctrl+I`, `Ctrl+K`. */
export const SHORTCUTS: Readonly<Record<string, Format>> = { b: 'bold', i: 'italic', k: 'link' };

/** The button a shortcut key stands for, in either case. */
export function formatForKey(key: string): Format | null {
  const k = key.toLowerCase();
  return Object.hasOwn(SHORTCUTS, k) ? SHORTCUTS[k] : null;
}

/** `format` applied to the selection `start`…`end` of `text`. A backwards or out-of-range selection is put right. */
export function applyFormat(format: Format, text: string, start: number, end: number): Edit {
  const a = Math.max(0, Math.min(start, end, text.length));
  const b = Math.min(text.length, Math.max(start, end));
  switch (format) {
    case 'bold':
      return wrapInline(MARKS.bold, text, a, b);
    case 'italic':
      return wrapInline(MARKS.italic, text, a, b);
    case 'math':
      return wrapInline(MARKS.math, text, a, b);
    case 'code':
      // Several lines are code to show as it is: a fenced block, not a span that runs the lines together.
      return trimmed(text, a, b).includes('\n')
        ? wrapBlock(text, a, b, CODE_FENCE)
        : wrapInline(MARKS.code, text, a, b);
    case 'display-math':
      return wrapBlock(text, a, b, MATH_FENCE);
    case 'link':
      return wrapLink(text, a, b);
    case 'quote':
    case 'bullets':
    case 'numbers':
      return wrapLines(format, text, a, b);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Inline marks: bold, italic, code, inline math

/**
 * A mark is `char` repeated on both sides. `strip(lead, trail)` is how many characters to take off each side, given
 * how many `char`s are on each side of the selection (0: the mark is not on).
 */
interface Mark {
  char: string;
  strip: (lead: number, trail: number) => number;
  around: (selected: string) => [string, string];
}

const MARKS = {
  // `**x**`: two stars or more on both sides. `***x***` is bold and italic both: bold takes two, leaving `*x*`.
  bold: { char: '*', strip: (l, t) => (Math.min(l, t) >= 2 ? 2 : 0), around: () => ['**', '**'] },
  // `*x*`: an odd number of stars (`**x**` is bold, not italic), one is taken off.
  italic: { char: '*', strip: (l, t) => Math.min(l, t) % 2, around: () => ['*', '*'] },
  // As many backticks on both sides as the span has. A span holding backticks needs a longer fence than its longest run.
  code: {
    char: '`',
    strip: (l, t) => (l === t ? l : 0),
    around: (s) => {
      const longest = Math.max(0, ...(s.match(/`+/g) ?? []).map((run) => run.length));
      const fence = '`'.repeat(longest + 1);
      // A backtick at an edge would join the fence: a space between keeps them apart, and Markdown drops it.
      const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
      return [fence + pad, pad + fence];
    },
  },
  // `$x$`, and a hand-written `$$x$$` loses one dollar and stays inline math.
  math: { char: '$', strip: (l, t) => (Math.min(l, t) >= 1 ? 1 : 0), around: () => ['$', '$'] },
} satisfies Record<string, Mark>;

/** The selection without the whitespace at its ends; a selection of only whitespace becomes a caret at its end. */
function trimmedRange(text: string, a: number, b: number): [number, number] {
  let from = a;
  let to = b;
  while (from < to && /\s/.test(text[from])) from++;
  while (to > from && /\s/.test(text[to - 1])) to--;
  return from === to ? [b, b] : [from, to];
}

function trimmed(text: string, a: number, b: number): string {
  const [from, to] = trimmedRange(text, a, b);
  return text.slice(from, to);
}

/** How many `char`s end right at `i`, no further back than `floor`. */
function runBefore(text: string, i: number, char: string, floor: number): number {
  let n = 0;
  while (i - n > floor && text[i - n - 1] === char) n++;
  return n;
}

/** How many `char`s start right at `i`, no further on than `ceil`. */
function runAfter(text: string, i: number, char: string, ceil: number): number {
  let n = 0;
  while (i + n < ceil && text[i + n] === char) n++;
  return n;
}

function wrapInline(mark: Mark, text: string, start: number, end: number): Edit {
  const [a, b] = trimmedRange(text, start, end);
  // The marks may be outside the selection (`**|x|**`), inside it (`|**x**|`) or across its edge: the run of
  // `char`s at each side is counted wherever it lies.
  const leadFrom = a - runBefore(text, a, mark.char, 0);
  const leadTo = a + runAfter(text, a, mark.char, b);
  const trailFrom = b - runBefore(text, b, mark.char, a);
  const trailTo = b + runAfter(text, b, mark.char, text.length);
  // A selection of nothing but marks has no text between them to be wrapped in them.
  const strip = leadTo > trailFrom ? 0 : mark.strip(leadTo - leadFrom, trailTo - trailFrom);
  if (strip > 0) {
    // Off: the first `strip` characters of the run before the text and the last `strip` of the run after it go.
    const removedAfterEnd = Math.max(0, Math.min(strip, b - (trailTo - strip)));
    return {
      text: text.slice(0, leadFrom) + text.slice(leadFrom + strip, trailTo - strip) + text.slice(trailTo),
      start: a - Math.min(strip, a - leadFrom),
      end: b - strip - removedAfterEnd,
    };
  }
  const [open, close] = mark.around(text.slice(a, b));
  return {
    text: text.slice(0, a) + open + text.slice(a, b) + close + text.slice(b),
    start: a + open.length,
    end: b + open.length,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Blocks on lines of their own: display math, fenced code

interface Fence {
  open: string;
  close: string;
  /** What an opening line may be (a code fence may carry a language) and what a closing one is. */
  isOpen: RegExp;
  isClose: RegExp;
}

const MATH_FENCE: Fence = { open: '$$', close: '$$', isOpen: /^ {0,3}\$\$\s*$/, isClose: /^ {0,3}\$\$\s*$/ };
const CODE_FENCE: Fence = { open: '```', close: '```', isOpen: /^ {0,3}```[^`]*$/, isClose: /^ {0,3}```\s*$/ };

/** Where the line holding position `i` starts. */
function lineStartOf(text: string, i: number): number {
  return i <= 0 ? 0 : text.lastIndexOf('\n', i - 1) + 1;
}

/** Where the line holding position `i` ends: at its newline, or the end of the text. */
function lineEndOf(text: string, i: number): number {
  const n = text.indexOf('\n', i);
  return n === -1 ? text.length : n;
}

function wrapBlock(text: string, start: number, end: number, fence: Fence): Edit {
  const [a, b] = trimmedRange(text, start, end);
  const first = lineStartOf(text, a);
  const last = lineEndOf(text, b);

  // Off, the fences on the lines just above and below the selected lines (the caret in an empty block is this).
  if (first > 0 && last < text.length) {
    const prev = lineStartOf(text, first - 1);
    const nextEnd = lineEndOf(text, last + 1);
    if (fence.isOpen.test(text.slice(prev, first - 1)) && fence.isClose.test(text.slice(last + 1, nextEnd))) {
      return {
        text: text.slice(0, prev) + text.slice(first, last) + text.slice(nextEnd),
        start: a - (first - prev),
        end: b - (first - prev),
      };
    }
  }
  // Off, the selection holding both fences.
  const firstEnd = lineEndOf(text, first);
  const lastStart = lineStartOf(text, last);
  if (
    lastStart > firstEnd &&
    fence.isOpen.test(text.slice(first, firstEnd)) &&
    fence.isClose.test(text.slice(lastStart, last))
  ) {
    const inner = text.slice(firstEnd + 1, Math.max(firstEnd + 1, lastStart - 1));
    return { text: text.slice(0, first) + inner + text.slice(last), start: first, end: first + inner.length };
  }

  // On: the block starts on a line of its own, and what follows it on its last line goes on one of its own.
  const before = /\S/.test(text.slice(first, a)) ? `${text.slice(0, a).replace(/[ \t]+$/, '')}\n` : text.slice(0, a);
  const after = /\S/.test(text.slice(b, last)) ? `\n${text.slice(b).replace(/^[ \t]+/, '')}` : text.slice(b);
  const inner = text.slice(a, b);
  const innerStart = before.length + fence.open.length + 1;
  return {
    text: `${before}${fence.open}\n${inner}\n${fence.close}${after}`,
    start: innerStart,
    end: innerStart + inner.length,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Link

// The words may run over a line break, but not over a blank line (which ends a paragraph, and so the link).
const LINK = /\[((?:[^[\]\n]|\n(?!\s*\n))*)\]\(([^()\n]*)\)/g;
const ADDRESS = /^(?:https?:\/\/|mailto:)\S+$/i;

function wrapLink(text: string, start: number, end: number): Edit {
  // Off: the selection lies in a link (not an image, `![alt](src)`) and the link goes, leaving its words.
  for (const m of text.matchAll(LINK)) {
    const at = m.index;
    const to = at + m[0].length;
    if (at > end) break;
    if (to < start || text[at - 1] === '!') continue;
    // A caret just outside the link is not in it.
    if (start === end ? start > at && start < to : start >= at && end <= to) {
      // With no words, the link was an address that was wrapped: the address is what is left.
      const words = m[1] || m[2];
      return { text: text.slice(0, at) + words + text.slice(to), start: at, end: at + words.length };
    }
  }
  const [a, b] = trimmedRange(text, start, end);
  const selected = text.slice(a, b);
  const put = (piece: string, caret: number): Edit => ({
    text: text.slice(0, a) + piece + text.slice(b),
    start: a + caret,
    end: a + caret,
  });
  // An address becomes the link's target, the words are to be written; words become the text, the address is next.
  if (ADDRESS.test(selected)) return put(`[](${selected})`, 1);
  if (selected === '') return put('[]()', 1);
  return put(`[${selected}]()`, selected.length + 3);
}

// ---------------------------------------------------------------------------------------------------------------
// Lines: quote, bullets, numbers

const QUOTED = /^ {0,3}> ?/;
const BULLET = /^(\s*)[-*+](?: +|$)/;
const NUMBERED = /^(\s*)\d{1,9}[.)](?: +|$)/;
const BLANK = /^\s*$/;

function wrapLines(format: 'quote' | 'bullets' | 'numbers', text: string, start: number, end: number): Edit {
  // A selection that ends at the start of a line does not take that line.
  const last = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const from = lineStartOf(text, start);
  const to = lineEndOf(text, last);
  const lines = text.slice(from, to).split('\n');
  const several = lines.length > 1;
  // In a selection of several lines the blank ones stay blank: they are the gaps between paragraphs and items.
  const content = lines.filter((line) => !BLANK.test(line));

  let out: string[];
  if (format === 'quote') {
    const off = content.length > 0 && content.every((line) => QUOTED.test(line));
    out = lines.map((line) =>
      off ? line.replace(QUOTED, '') : QUOTED.test(line) ? line : several && BLANK.test(line) ? '>' : `> ${line}`,
    );
  } else {
    const own = format === 'bullets' ? BULLET : NUMBERED;
    const off = content.length > 0 && content.every((line) => own.test(line));
    let n = 0;
    out = lines.map((line) => {
      if (off) return line.replace(own, '$1');
      if (several && BLANK.test(line)) return line;
      // Another kind of list is changed over to this one, never nested in it.
      const rest = line.replace(BULLET, '$1').replace(NUMBERED, '$1');
      const indent = /^\s*/.exec(rest)![0];
      return `${indent}${format === 'bullets' ? '- ' : `${++n}. `}${rest.slice(indent.length)}`;
    });
  }

  const block = out.join('\n');
  const edited = text.slice(0, from) + block + text.slice(to);
  // One line: the caret stays where it was in the words, whatever was put before them. Several: the lines stay selected.
  if (start === end) {
    const caret = Math.max(from, start + out[0].length - lines[0].length);
    return { text: edited, start: caret, end: caret };
  }
  return { text: edited, start: from, end: from + block.length };
}
