import { describe, expect, it } from 'vitest';
import {
  cleanDisplayName,
  displayNameProblem,
  hasCheckMark,
  isReservedVerifierSlug,
  verifierNameProblem,
} from '@/lib/names';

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

describe('I77-AC9: a verifier’s name can’t pass for official', () => {
  it('refuses tick-like signs, “official” and the platform’s names', () => {
    for (const name of [
      'Lean 4 ✔',
      'Lean √',
      'Lean ⍻',
      'Lean ⓥ',
      'Lean 🆗',
      'Official Lean',
      'Lean by qedmarket',
      'ProofExchange Lean',
    ])
      expect(verifierNameProblem(name), name).not.toBeNull();
    // Spelled to slip past a plain match (#78's review): normalised before matching.
    for (const name of [
      'Lean 0ff1c1al',
      'Lean ｏｆｆｉｃｉａｌ',
      'Lean offi\u200Bcial',
      'qed-market Lean',
      'qed_market',
      'ProofXchange',
      'Lean off.icial',
      'proof x change',
    ])
      expect(verifierNameProblem(name), name).not.toBeNull();
    // Cyrillic, Greek and small-capital look-alikes are read as the Latin letters they pass for.
    for (const name of [
      'Lean \u043Efficial', // Cyrillic о
      'Lean \u039F\u0493\u0493\u0456\u0441\u0456\u0430\u029F', // Greek Ο, Cyrillic ғ і с а, small-capital ʟ
      '\u1D0F\uA730\uA730\u026A\u1D04\u026A\u1D00\u029F Lean', // small capitals
      'q\u0435d m\u0430rket', // Cyrillic е, а
    ])
      expect(verifierNameProblem(name), name).not.toBeNull();
    expect(verifierNameProblem('Lean 4 + Mathlib (leanvfy)')).toBeNull();
  });

  it('PR78-names: reads i, l, I, 1, |, ӏ and ǀ as one letter, so one-stroke look-alikes are refused', () => {
    for (const name of [
      'Lean officiaI', // capital I
      'Lean officia1',
      'Lean officia|',
      'Lean officia\u04CF', // Cyrillic ӏ
      'Lean officia\u01C0', // ǀ
      'Lean off\u04C0cial', // Cyrillic capital Ӏ
      'Lean offIciaI',
      'Lean off|c|al',
      'Lean 0FF1C1A|',
      'Lean ofﬁcial', // the ligature ﬁ
    ])
      expect(verifierNameProblem(name), name).not.toBeNull();
    // The legitimate names keep passing: l and i are folded only for matching.
    for (const name of [
      'Lean 4 + Mathlib (leanvfy)',
      'Lean 4 (community rules)',
      'Isabelle/HOL',
      'Coq | Rocq',
      'Lean 4',
    ])
      expect(verifierNameProblem(name), name).toBeNull();
  });

  it('matches whole words only, so ordinary names pass', () => {
    for (const name of [
      'Administration Lean',
      'Badminton Lean',
      'Marcel Verified-Proofs',
      'Unverified Lean',
      'Verified Lean',
      'Lean admin',
      'Officials League',
      'Proof Exchanger',
      'Ελληνικά Lean',
      'Лин верификатор',
    ])
      expect(verifierNameProblem(name), name).toBeNull();
  });
});

describe('#78 review: the look-alikes that still passed, and display names', () => {
  it('refuses officiaƖ, officiaǃ, offiⵏcial, officia! and qedrnarket as verifier names', () => {
    for (const name of ['Lean officiaƖ', 'officiaǃ', 'offiⵏcial', 'officia!', 'qedrnarket checker'])
      expect(verifierNameProblem(name)).not.toBeNull();
    // Ordinary names with "rn" or "!" still pass.
    for (const name of ['Learn Lean', 'Modern prover!', 'Corner cases']) expect(verifierNameProblem(name)).toBeNull();
  });

  it('refuses a display name that passes for the platform account', () => {
    for (const name of ['qedmarket', 'QED Market', 'qedrnarket', 'qedmarket √', 'Ada ⓥ', 'proof🆗']) {
      expect(displayNameProblem(name)).not.toBeNull();
    }
    // "Official" is a fine name for a person; only the platform's names and tick-like signs are refused.
    for (const name of ['Ada Lovelace', 'Official Ostrich', 'Market Maker'])
      expect(displayNameProblem(name)).toBeNull();
  });
});

describe('#95 review: the platform’s verifier slugs are reserved for admins', () => {
  it('reserves lean, official, admin and the lean-v<n>, qed and proofexchange families', () => {
    for (const slug of [
      'lean',
      'official',
      'admin',
      'lean-v2',
      'lean-v2-beta',
      'lean-v3',
      'qed',
      'qedmarket',
      'proofexchange-lean',
    ])
      expect(isReservedVerifierSlug(slug), slug).toBe(true);
  });

  it('leaves other slugs, a community Lean verifier’s among them, to anyone', () => {
    for (const slug of ['lean-community', 'lean-4-community', 'coq', 'my-lean', 'leanvfy'])
      expect(isReservedVerifierSlug(slug), slug).toBe(false);
  });
});
