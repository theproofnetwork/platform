import { describe, expect, it } from 'vitest';
import { markLabels } from '@/lib/chart';

const at = (iso: string) => Date.parse(iso);

describe('#78: the date markers of a zoomed chart', () => {
  it('write days while the markers are a day or more apart', () => {
    expect(markLabels([at('2026-11-08T00:00:00Z'), at('2026-11-15T00:00:00Z'), at('2026-11-22T00:00:00Z')])).toEqual([
      '08.11',
      '15.11',
      '22.11',
    ]);
  });

  it('switch to the hour when closer, the date only on the first marker of a day', () => {
    const ts = ['2026-11-08T18:00:00Z', '2026-11-08T21:00:00Z', '2026-11-09T00:00:00Z', '2026-11-09T03:00:00Z'].map(at);
    expect(markLabels(ts)).toEqual(['08.11 18:00', '21:00', '09.11', '03:00']);
  });

  it('never repeats a label on markers of one day, even when spaced by trade', () => {
    const ts = ['2026-11-08T09:12:00Z', '2026-11-08T11:40:00Z', '2026-11-08T15:05:00Z'].map(at);
    const labels = markLabels(ts);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels).toEqual(['08.11 09:12', '11:40', '15:05']);
    expect(markLabels([])).toEqual([]);
    expect(markLabels([at('2026-11-08T09:12:00Z')])).toEqual(['08.11']);
  });
});
