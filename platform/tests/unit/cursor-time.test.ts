import { describe, expect, it } from 'vitest';
import { isCursorTime } from '@/lib/cursor-time';

describe('isCursorTime: what a keyset cursor may carry to Postgres', () => {
  it('takes the times cursors are made of: Postgres to the microsecond, or a JS Date', () => {
    for (const ok of [
      '2026-11-25T12:00:00.123456Z',
      new Date('2026-11-25T12:00:00.123Z').toISOString(),
      '2026-11-25T12:00:00Z',
      '2026-11-25T12:00:00.1Z',
      '2028-02-29T23:59:59.999999Z',
      '0001-01-01T00:00:00.000000Z',
    ]) {
      expect(isCursorTime(ok), ok).toBe(true);
    }
  });

  it('refuses a time Postgres would refuse, and anything that is not one', () => {
    for (const bad of [
      '0000-01-01T00:00:00.000000Z', // no year 0
      '2026-02-30T00:00:00.000000Z', // no 30th of February
      '2027-02-29T00:00:00.000000Z', // not a leap year
      '2026-13-01T00:00:00.000000Z',
      '2026-11-25T24:00:00.000000Z',
      '2026-11-25T23:59:60.000000Z',
      '2026-11-25T12:00:00.1234567Z', // more than microseconds
      '2026-11-25 12:00:00Z',
      '2026-11-25T12:00:00+01:00',
      "2026-11-25T12:00:00Z'; drop table markets; --",
      '',
      undefined,
      42,
    ]) {
      expect(isCursorTime(bad), String(bad)).toBe(false);
    }
  });
});
