import { describe, expect, it } from 'vitest';
import { blocksSending, handleFeedback, type HandleAnswer } from '@/lib/handle-check';
import { handleFrom, handleProblem, handleShapeProblem, isReservedHandle, normaliseHandle } from '@/lib/handles';

describe('F-360: what a handle is', () => {
  it('normalises what is typed: trimmed, without the @, lower-case, full-width forms folded', () => {
    expect(normaliseHandle('  @Ada-Lovelace ')).toBe('ada-lovelace');
    expect(normaliseHandle('ＡＤＡ')).toBe('ada');
    expect(normaliseHandle('')).toBe('');
  });

  it('accepts 3 to 30 letters and digits with single hyphens between them', () => {
    for (const ok of ['ada', 'a1b', 'ada-lovelace', 'x'.repeat(30), '123', 'a-b-c']) {
      expect(handleShapeProblem(ok), ok).toBeNull();
    }
    for (const bad of ['', 'ab', 'x'.repeat(31), '-ada', 'ada-', 'a--b', 'a_b', 'a b', 'a.b', 'ünï', 'ADA', '@ada']) {
      expect(handleShapeProblem(bad), bad).toEqual(expect.any(String));
    }
  });

  it('keeps back the platform’s words, its look-alikes and the prefixes it makes handles with', () => {
    for (const kept of [
      'qedmarket',
      'qed-market',
      'qedrnarket',
      'proofexchange',
      'admin',
      'house',
      'official',
      'deleted',
      'deleted-ab12cd',
      'former-qedmarket-ab12',
      'trader-ab12',
    ]) {
      expect(isReservedHandle(kept), kept).toBe(true);
      expect(handleProblem(kept), kept).toBe('that handle is taken');
    }
    for (const fine of ['ada', 'tradeoff', 'houses', 'administer']) {
      expect(isReservedHandle(fine), fine).toBe(false);
      expect(handleProblem(fine), fine).toBeNull();
    }
  });

  it('F-360: a handle made from a name is as it always was', () => {
    expect(handleFrom('Ada Lovelace')).toBe('ada-lovelace');
    expect(handleFrom('Émile Borel')).toBe('emile-borel');
    expect(handleFrom('Al')).toBe('trader');
    expect(handleFrom('qedmarket')).toBe('qedmarket-trader');
    expect(handleFrom('x'.repeat(50))).toHaveLength(30);
  });
});

describe('F-360: what the handle field says', () => {
  const free: HandleAnswer = { handle: 'ada', status: 'free', problem: null };
  const taken: HandleAnswer = { handle: 'ada', status: 'taken', problem: 'that handle is taken' };

  it('says nothing for nothing, and “checking” until the answer for what is typed arrives', () => {
    expect(handleFeedback('', null, null, false).kind).toBe('none');
    expect(handleFeedback('ada', null, null, false).kind).toBe('checking');
    // An answer for an older handle is not an answer for this one.
    expect(handleFeedback('ada', null, { ...free, handle: 'ad' }, false).kind).toBe('checking');
  });

  it('judges a bad shape at once, without an answer', () => {
    const f = handleFeedback('a b', null, null, false);
    expect(f.kind).toBe('invalid');
    expect(f.text).toMatch(/letters/);
  });

  it('turns the answer into free or taken, whatever case it was typed in', () => {
    expect(handleFeedback('Ada', null, free, false)).toEqual({ kind: 'free', text: '@ada is free.' });
    expect(handleFeedback('@ADA', null, taken, false).kind).toBe('taken');
  });

  it('says so when the check failed, and then lets the form go: the server decides', () => {
    const f = handleFeedback('ada', null, null, true);
    expect(f.kind).toBe('error');
    expect(blocksSending(f)).toBe(false);
  });

  it('knows the account’s own handle', () => {
    expect(handleFeedback('Ada', 'ada', null, false).kind).toBe('same');
  });

  it('refuses to send only what is known to be wrong', () => {
    expect(blocksSending(handleFeedback('ada', null, taken, false))).toBe(true);
    expect(blocksSending(handleFeedback('ab', null, null, false))).toBe(true);
    expect(blocksSending(handleFeedback('ada', null, free, false))).toBe(false);
    expect(blocksSending(handleFeedback('ada', null, null, false))).toBe(false);
  });
});
