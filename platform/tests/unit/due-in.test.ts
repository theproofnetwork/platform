import { describe, expect, it } from 'vitest';
import { dueIn, dueInRefreshMs } from '@/lib/format';

const NOW = Date.UTC(2026, 10, 23, 12, 0, 0);
const at = (ms: number) => new Date(NOW + ms).toISOString();
const S = 1000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;

describe('dueIn', () => {
  it('ticks as a clock in the last hour', () => {
    expect(dueIn(at(12 * M + 5 * S), NOW)).toBe('in 12:05');
    expect(dueIn(at(59 * M + 59 * S), NOW)).toBe('in 59:59');
    expect(dueIn(at(9 * S), NOW)).toBe('in 0:09');
    // A part second rounds up, so the clock reads 0:01 until it is due, never 0:00 early.
    expect(dueIn(at(200), NOW)).toBe('in 0:01');
  });

  it('shows hours and minutes within a day', () => {
    expect(dueIn(at(H), NOW)).toBe('in 1h');
    expect(dueIn(at(5 * H + 12 * M), NOW)).toBe('in 5h 12m');
    expect(dueIn(at(23 * H + 59 * M), NOW)).toBe('in 23h 59m');
  });

  it('shows whole days within a month', () => {
    expect(dueIn(at(D), NOW)).toBe('in 1 day');
    expect(dueIn(at(3 * D + 2 * H), NOW)).toBe('in 3 days');
    expect(dueIn(at(29 * D), NOW)).toBe('in 29 days');
  });

  it('shows the date further out', () => {
    expect(dueIn(at(30 * D), NOW)).toBe('23 Dec 2026');
    expect(dueIn('2027-09-13T09:05:00Z', NOW)).toBe('13 Sep 2027');
  });

  it('reads "now" once due', () => {
    expect(dueIn(at(0), NOW)).toBe('now');
    expect(dueIn(at(-5 * M), NOW)).toBe('now');
  });

  it('refreshes every second in the last hour, every minute within a month, else never', () => {
    expect(dueInRefreshMs(at(10 * M), NOW)).toBe(S);
    expect(dueInRefreshMs(at(5 * H), NOW)).toBe(M);
    expect(dueInRefreshMs(at(40 * D), NOW)).toBeNull();
    expect(dueInRefreshMs(at(-S), NOW)).toBeNull();
  });
});
