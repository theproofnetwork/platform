import { describe, expect, it } from 'vitest';
import { dateMarks } from '@/components/PriceChart';

const HOUR = 3_600_000;
const pad = { l: 40, r: 40 };
const W = 6.7;

/** The label boxes: each mark's, centred on it, and the end labels', at the edges. */
function boxes(width: number, marks: { x: number; label: string }[], ends: { l: number; r: number }) {
  return [
    [pad.l, pad.l + ends.l],
    ...marks.map((m) => [m.x - (m.label.length * W) / 2, m.x + (m.label.length * W) / 2]),
    [width - pad.r - ends.r, width - pad.r],
  ];
}

describe('#78: date markers never write over another label', () => {
  it('keeps clear of a long start label ("28 Nov, 15:01 UTC") and of each other', () => {
    const t0 = Date.UTC(2026, 10, 28, 15, 1);
    const t1 = t0 + 20 * HOUR;
    const ends = { l: '28 Nov, 15:01 UTC'.length * W, r: 'now'.length * W };
    for (const width of [300, 420, 640, 900]) {
      const marks = dateMarks(width, pad, true, [], t0, t1, () => 0, ends);
      const b = boxes(width, marks, ends);
      for (let i = 1; i < b.length; i++) expect(b[i][0]).toBeGreaterThan(b[i - 1][1]);
      // The first marker shown carries its date.
      if (marks.length) expect(marks[0].label).toMatch(/^\d\d\.\d\d/);
    }
  });
});
