/**
 * The end of a step's log, for its submitter to read why the step failed (#313). A log is what a run of submitted
 * code printed, so it can hold anything: only so much of it is read and kept, and it is made plain text, one line
 * after another, without anything a terminal or a page would act on. It is still shown as text only, never as
 * Markdown or HTML.
 */

/** How much of a log's end is read from the store. */
export const TAIL_BYTES = 4096;
/** How many of its last lines are kept, and how many characters at most. */
export const TAIL_LINES = 20;
export const TAIL_CHARS = 2000;

/** Escape sequences: CSI (colours, cursor moves), OSC (titles, links), and other two-character ones. */
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]?|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-_]?/g;
/**
 * What is left of control characters but the tab, and invisible ones that change how text around them reads:
 * zero-width characters, bidirectional overrides and isolates (as in "Trojan Source"), line and paragraph
 * separators, the byte order mark, and interlinear annotations.
 */
const INVISIBLE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;

/**
 * The last lines of a log, from the last bytes of it. `whole`: these are all of it; otherwise the first line,
 * which was likely cut, is left out. Empty when nothing readable is left.
 */
export function logTail(bytes: Uint8Array, whole: boolean): string {
  let text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes);
  let lines = text.split('\n');
  if (!whole && lines.length > 1) lines = lines.slice(1);
  lines = lines
    // A carriage return goes back to the line's start, as for a progress bar: what is shown is what came last.
    .map((line) => line.replace(/\r+$/, '').split('\r').at(-1)!)
    .map((line) => line.replace(ESCAPES, '').replace(INVISIBLE, '').trimEnd());
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  text = lines.slice(-TAIL_LINES).join('\n');
  if (text.length > TAIL_CHARS) {
    const cut = text.slice(-TAIL_CHARS);
    // From a line's start, when there is one.
    const start = cut.indexOf('\n');
    text = start >= 0 && start < cut.length - 1 ? cut.slice(start + 1) : cut;
  }
  // A cut may split a pair of surrogates.
  return text.replace(/^\n+/, '').toWellFormed();
}
