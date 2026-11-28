import { describe, expect, it } from 'vitest';
import { cleanDisplayName, hasCheckMark } from '@/lib/names';

describe('cleanDisplayName', () => {
  it('drops the bidirectional controls that make a name show as something else', () => {
    // RLO … PDF: "kurt" written to show as "truk@ admin" beside the handle.
    expect(cleanDisplayName('‮nimda @kurt‬')).toBe('nimda @kurt');
    expect(cleanDisplayName('⁦Ada⁩ ‏Lovelace‎؜')).toBe('Ada Lovelace');
    expect(cleanDisplayName('  Emmy Noether  ')).toBe('Emmy Noether');
    expect(cleanDisplayName('‮‬')).toBe('');
  });

  it('keeps every other character, right-to-left scripts included', () => {
    expect(cleanDisplayName('مريم ميرزاخاني')).toBe('مريم ميرزاخاني');
    expect(cleanDisplayName('Paul Erdős')).toBe('Paul Erdős');
  });
});

describe('I77-AC9: no name draws the official tick', () => {
  it('finds check marks, and strips them where a name can’t be refused', () => {
    for (const tick of ['✓', '✔', '☑', '✅', '🗸', '🗹']) expect(hasCheckMark(`Ada ${tick}`)).toBe(true);
    expect(hasCheckMark('Ada Lovelace')).toBe(false);
    expect(cleanDisplayName('Lean 4 ✔ Official')).toBe('Lean 4 Official');
    expect(cleanDisplayName('✅')).toBe('');
  });
});
