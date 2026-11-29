import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkMigrationsDir, migrationProblems, type JournalEntry } from '../../scripts/check-migrations';

const entry = (idx: number, when: number, name = `m${idx}`): JournalEntry => ({
  idx,
  when,
  tag: `${String(idx).padStart(4, '0')}_${name}`,
});
const filesOf = (entries: JournalEntry[]) => entries.map((e) => `${e.tag}.sql`);

describe('the migrations check (review of #113)', () => {
  it('I103: passes the repository’s own drizzle folder', () => {
    expect(checkMigrationsDir(fileURLToPath(new URL('../../drizzle', import.meta.url)))).toEqual([]);
  });

  it('I103: passes numbers in order with increasing `when`', () => {
    const entries = [entry(0, 100), entry(1, 200), entry(2, 300)];
    expect(migrationProblems([...filesOf(entries), 'meta'], entries)).toEqual([]);
  });

  it('I103: fails when two migrations share a number', () => {
    const entries = [entry(0, 100), entry(1, 200, 'transfers')];
    const problems = migrationProblems([...filesOf(entries), '0001_terms_acceptance.sql'], entries);
    expect(problems).toContainEqual(
      'migration number 0001 is used by 0001_terms_acceptance.sql and 0001_transfers.sql',
    );
    expect(problems).toContainEqual('0001_terms_acceptance.sql is not in the journal');
  });

  it('I103: fails when a `when` is not greater than the one before', () => {
    for (const later of [150, 200]) {
      const entries = [entry(0, 100), entry(1, 200), entry(2, later)];
      const problems = migrationProblems(filesOf(entries), entries);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^journal entry 0002_m2 has when \d+, not after 0001_m1's 200/);
    }
  });

  it('I103: fails on a journal out of order, a tag without its file, and a badly named file', () => {
    const entries = [entry(0, 100), { idx: 2, when: 200, tag: '0002_gap' }];
    const problems = migrationProblems(['0000_m0.sql', 'Init.sql'], entries);
    expect(problems).toEqual(
      expect.arrayContaining([
        'Init.sql: not named NNNN_name.sql',
        'journal entry 1 (0002_gap) has idx 2',
        'journal entry 1 has tag 0002_gap, which does not start with its number',
        'journal entry 0002_gap has no file 0002_gap.sql',
      ]),
    );
  });
});
