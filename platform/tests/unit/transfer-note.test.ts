import { describe, expect, it } from 'vitest';
import { cleanTransferNote, TRANSFER_NOTE_MAX } from '@/lib/transfer-note';

describe('cleanTransferNote (issue #70)', () => {
  it('I70: keeps a note to one line, without control or bidirectional characters, trimmed', () => {
    expect(cleanTransferNote('  for the\r\npool\t ')).toBe('for the pool');
    expect(cleanTransferNote('kurt‮nimda')).toBe('kurt nimda');
    expect(cleanTransferNote('a\u0007b⁦c')).toBe('a b c');
    expect(cleanTransferNote('<script>alert(1)</script>')).toBe('<script>alert(1)</script>');
  });

  it('I70: makes an empty or blank note null', () => {
    expect(cleanTransferNote(undefined)).toBeNull();
    expect(cleanTransferNote(null)).toBeNull();
    expect(cleanTransferNote(' \n‎ ')).toBeNull();
  });

  it('I70: never makes a note longer', () => {
    const long = ' x'.repeat(TRANSFER_NOTE_MAX / 2);
    expect(cleanTransferNote(long)!.length).toBeLessThanOrEqual(long.length);
  });
});
