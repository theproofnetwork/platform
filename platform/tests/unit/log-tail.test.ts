/** The end of a failed step's log, as its submitter reads it (#313). */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { logTail, TAIL_BYTES, TAIL_CHARS, TAIL_LINES } from '@/server/compute/log-tail';

const bytes = (text: string) => new TextEncoder().encode(text);
const ch = (...points: number[]) => String.fromCodePoint(...points);

describe('F-313-AC2: the end of a log is bounded plain text', () => {
  it('keeps what the plan step of #313 printed, as it was', () => {
    const log =
      '+ /opt/px/plan /tmp/ws /tmp/overrides.json WindFireConfinement.Proof /tmp/plan.json\nno module WindFireConfinement.Proof\n';
    expect(logTail(bytes(log), true)).toBe(log.trimEnd());
  });

  it('keeps the last lines, and leaves out the first one read of a longer log, which is likely cut', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    expect(logTail(bytes(lines.join('\n')), true).split('\n')).toEqual(lines.slice(-TAIL_LINES));
    expect(logTail(bytes('ne 7 (cut)\nline 8\nline 9'), false)).toBe('line 8\nline 9');
    // One line only: nothing else to show.
    expect(logTail(bytes('the only line'), false)).toBe('the only line');
  });

  it('is never longer than its limit, also of one long line', () => {
    expect(logTail(bytes('x'.repeat(TAIL_BYTES)), true)).toHaveLength(TAIL_CHARS);
    const long = Array.from({ length: 10 }, (_, i) => `${i}`.repeat(300)).join('\n');
    const tail = logTail(bytes(long), true);
    expect(tail.length).toBeLessThanOrEqual(TAIL_CHARS);
    // From the start of the first whole line that fits.
    expect(tail.startsWith('4'.repeat(300))).toBe(true);
  });

  it('drops terminal escapes, control characters and invisible ones', () => {
    const log = [
      '\x1b[31merror:\x1b[0m bad',
      '\x1b]8;;https://evil.example\x07click\x1b]8;;\x07',
      `a${ch(0x202e)}gnp.exe${ch(0x202c)} b${ch(0x200b)}c${ch(0x2028)}d${ch(0xfeff)}`,
      'nul\x00 bell\x07 back\x08 del\x7f c1\x85',
      'tab\tstays',
      'progress 10%\rprogress 100%',
      'windows line\r',
    ].join('\n');
    expect(logTail(bytes(log), true)).toBe(
      [
        'error: bad',
        'click',
        'agnp.exe bcd',
        'nul bell back del c1',
        'tab\tstays',
        'progress 100%',
        'windows line',
      ].join('\n'),
    );
  });

  it('replaces bytes that are no UTF-8, and a character cut in two', () => {
    const cut = bytes(`${ch(0x1f600)}ok`).slice(1);
    expect(logTail(cut, true)).toBe(`${ch(0xfffd).repeat(3)}ok`);
    expect(logTail(new Uint8Array([0xff, 0x41]), true)).toBe(`${ch(0xfffd)}A`);
  });

  it('is plain, well-formed text within its limits, whatever the bytes', () =>
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: TAIL_BYTES }), fc.boolean(), (data, whole) => {
        const tail = logTail(data, whole);
        expect(tail.length).toBeLessThanOrEqual(TAIL_CHARS);
        expect(tail.split('\n').length).toBeLessThanOrEqual(TAIL_LINES);
        expect(tail.isWellFormed()).toBe(true);
        expect(tail).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
      }),
    ));
});
