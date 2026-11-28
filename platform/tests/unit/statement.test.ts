import { describe, expect, it } from 'vitest';
import {
  blobUrl,
  excerptDeclaration,
  fullStatement,
  lineCount,
  linesLabel,
  rawSourceUrl,
  STATEMENT_MAX_CHARS,
} from '@/lib/statement';

const git = { repoUrl: 'https://github.com/leanprover-community/mathlib4', commit: 'a'.repeat(40) };

describe('statement URLs', () => {
  it('builds the raw file and blob URLs for a GitHub module at its commit', () => {
    expect(rawSourceUrl(git, 'Mathlib.NumberTheory.Real.Irrational')).toBe(
      `https://raw.githubusercontent.com/leanprover-community/mathlib4/${'a'.repeat(40)}/Mathlib/NumberTheory/Real/Irrational.lean`,
    );
    expect(blobUrl(git, 'Challenge', { start: 3, end: 9 })).toBe(
      `https://github.com/leanprover-community/mathlib4/blob/${'a'.repeat(40)}/Challenge.lean#L3-L9`,
    );
  });

  it('accepts :443 and .git, and refuses anything not on GitHub', () => {
    expect(rawSourceUrl({ ...git, repoUrl: 'https://github.com:443/o/r.git' }, 'M')).toBe(
      `https://raw.githubusercontent.com/o/r/${'a'.repeat(40)}/M.lean`,
    );
    expect(rawSourceUrl({ ...git, repoUrl: 'https://gitlab.com/o/r' }, 'M')).toBeNull();
    expect(rawSourceUrl({ ...git, repoUrl: 'https://github.com.evil.io/o/r' }, 'M')).toBeNull();
    expect(rawSourceUrl({ ...git, repoUrl: 'https://github.com/o/r/extra' }, 'M')).toBeNull();
  });
});

const MATHLIB = `theorem irrational_sqrt_ofNat_iff {n : ℕ} [n.AtLeastTwo] :
    Irrational √(ofNat(n)) ↔ ¬IsSquare (OfNat.ofNat n) :=
  irrational_sqrt_natCast_iff

/-- **Irrationality of the Square Root of 2** -/
theorem irrational_sqrt_two : Irrational (√2) := by
  simpa using Nat.prime_two.irrational_sqrt

/--
This can be used as
-/
theorem other : True := trivial`;

describe('excerptDeclaration', () => {
  it('finds the declaration with its doc comment and stops at the blank line', () => {
    const e = excerptDeclaration(MATHLIB, 'irrational_sqrt_two');
    expect(e).toMatchObject({ startLine: 5, endLine: 7, truncated: false, found: true });
    expect(e.code).toBe(
      '/-- **Irrationality of the Square Root of 2** -/\ntheorem irrational_sqrt_two : Irrational (√2) := by\n  simpa using Nat.prime_two.irrational_sqrt',
    );
  });

  it('matches a qualified name by its suffix, since a namespace may supply the rest', () => {
    const source = 'namespace Challenges.Collatz\n\ntheorem collatz : ∀ n ≥ 1, ∃ k, f^[k] n = 1 := sorry\n\nend';
    const e = excerptDeclaration(source, 'Challenges.Collatz.collatz');
    expect(e).toMatchObject({ startLine: 3, found: true });
    expect(e.code).toBe('theorem collatz : ∀ n ≥ 1, ∃ k, f^[k] n = 1 := sorry');
  });

  it('does not match a longer name that merely starts the same', () => {
    const source = 'theorem collatz_aux : True := trivial\n\ntheorem collatz : True := trivial';
    expect(excerptDeclaration(source, 'collatz').startLine).toBe(3);
  });

  it('keeps a multi-line doc comment and attributes, not the declaration above', () => {
    const source = 'def f := 1\n/--\n Docs.\n-/\n@[simp]\nprivate theorem t : f = 1 := rfl';
    const e = excerptDeclaration(source, 't');
    expect(e.startLine).toBe(2);
    expect(e.code.split('\n')[0]).toBe('/--');
  });

  it('does not take an unrelated line above as part of it', () => {
    const e = excerptDeclaration('def f := 1\ntheorem t : f = 1 := rfl', 't');
    expect(e).toMatchObject({ startLine: 2, code: 'theorem t : f = 1 := rfl' });
  });

  it('truncates a long declaration and says so', () => {
    const body = Array.from({ length: 30 }, (_, i) => `  step${i}`).join('\n');
    const e = excerptDeclaration(`theorem big : True := by\n${body}`, 'big', 5);
    expect(e).toMatchObject({ startLine: 1, endLine: 5, truncated: true });
    expect(e.code.split('\n')).toHaveLength(5);
  });

  it('shows the start of the file when the declaration is not found', () => {
    const e = excerptDeclaration('import Mathlib\n\n-- nothing here', 'missing', 2);
    expect(e).toMatchObject({ found: false, startLine: 1, endLine: 2, truncated: true, code: 'import Mathlib\n' });
  });
});

describe('I18-AC2: fullStatement', () => {
  it('is the whole declaration with its doc comment, uncut', () => {
    const long = [
      '/-- Infinitely many twin primes. -/',
      'theorem twin_primes :',
      ...Array(20).fill('    True ∧'),
      '    True := sorry',
    ];
    const source = ['import Mathlib', '', ...long, '', 'theorem other : True := trivial'].join('\n');
    expect(fullStatement(source, 'Challenges.twin_primes')).toBe(long.join('\n'));
  });

  it('is null when the file does not declare the theorem', () => {
    expect(fullStatement(MATHLIB, 'missing_theorem')).toBeNull();
  });

  it('is cut at STATEMENT_MAX_CHARS, never inside a character', () => {
    const source = `theorem big : ${'True ∧ '.repeat(3000)}True := sorry`;
    expect(fullStatement(source, 'big')).toHaveLength(STATEMENT_MAX_CHARS);
    // `theorem k : ` is 12 characters; then 𝕜 (two UTF-16 units) straddles the cut.
    const wide = `theorem k : ${'x'.repeat(STATEMENT_MAX_CHARS - 13)}𝕜 := sorry`;
    const cut = fullStatement(wide, 'k')!;
    expect(cut).toHaveLength(STATEMENT_MAX_CHARS - 1);
    expect(cut.endsWith('x')).toBe(true);
  });
});

describe('I77-AC8: "view full source" says how long the module is', () => {
  it('counts the file’s lines, a final newline ending the last one, and says it short', () => {
    expect(lineCount('a\nb\n')).toBe(2);
    expect(lineCount('a\r\nb\r\nc')).toBe(3);
    expect(lineCount('')).toBe(0);
    expect(linesLabel(1)).toBe('1 line');
    expect(linesLabel(843)).toBe('843 lines');
    expect(linesLabel(5234)).toBe('5.2k lines');
    expect(linesLabel(12000)).toBe('12k lines');
  });
});
