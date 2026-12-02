import { describe, expect, it } from 'vitest';
import { migrationVerdict } from '../../scripts/check-deployed-migrations';
import type { JournalEntry } from '../../scripts/check-migrations';

const entries: JournalEntry[] = [
  { idx: 0, when: 100, tag: '0000_init' },
  { idx: 1, when: 200, tag: '0001_transfers' },
  { idx: 2, when: 300, tag: '0002_pro_layout' },
];
const health = (migration: unknown) => ({ status: 'ok', database: 'ok', migration });

/** The deploy refuses a database that hasn't run the migrations it ships (issue #241). */
describe('the deployed-migrations check', () => {
  it('passes when the database has the newest migration', () => {
    expect(migrationVerdict(entries, health(300))).toEqual({ ok: true });
  });

  it('passes when the database is ahead (a branch migrated it)', () => {
    expect(migrationVerdict(entries, health(400))).toEqual({ ok: true });
  });

  it('fails and names every migration the database has not run', () => {
    const verdict = migrationVerdict(entries, health(100));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reason).toContain('0001_transfers, 0002_pro_layout');
      expect(verdict.reason).not.toContain('0000_init');
    }
  });

  it('fails when the Worker cannot read the migrations', () => {
    expect(migrationVerdict(entries, health(null)).ok).toBe(false);
  });

  it('passes with a note when the running Worker predates the check', () => {
    expect(migrationVerdict(entries, { status: 'ok', database: 'ok' })).toMatchObject({ ok: true, note: expect.any(String) });
  });
});
