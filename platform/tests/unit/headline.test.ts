import { describe, expect, it } from 'vitest';
import { HEADLINES, headlineArm, headlineFromDocument, headlineTag } from '@/lib/headline';

describe('the headline A/B test (#171)', () => {
  it('F-171-AC14: a new visitor gets either arm, half and half; a returning one keeps theirs', () => {
    expect(headlineArm(undefined, () => 0.1)).toBe('a');
    expect(headlineArm(undefined, () => 0.9)).toBe('b');
    expect(headlineArm('b', () => 0.1)).toBe('b');
    expect(headlineArm('zzz', () => 0.9)).toBe('b');
    expect(HEADLINES.a.title).toBe('Bet on what gets proved.');
    expect(HEADLINES.b.title).toBe('Prediction markets for math problems.');
  });

  it('F-171-AC15: the arm is read back from the cookie and tags analytics hits', () => {
    expect(headlineFromDocument('x=1; headline=a; y=2')).toBe('a');
    expect(headlineFromDocument('headline=b')).toBe('b');
    expect(headlineFromDocument('headline=c')).toBeUndefined();
    expect(headlineFromDocument('')).toBeUndefined();
    expect(headlineTag('a')).toBe('headline-a');
  });
});
