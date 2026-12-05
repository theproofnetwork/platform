import { describe, expect, it } from 'vitest';
import { HEADLINE_DEFAULT, HEADLINES, headlineArm, headlineFromDocument, headlineTag } from '@/lib/headline';

describe('the headline A/B test (#171)', () => {
  it('F-171-AC14: a new visitor gets either arm, half and half; a returning one keeps theirs', () => {
    expect(headlineArm(undefined, () => 0.1, true)).toBe('a');
    expect(headlineArm(undefined, () => 0.9, true)).toBe('b');
    expect(headlineArm('b', () => 0.1, true)).toBe('b');
    expect(headlineArm('zzz', () => 0.9, true)).toBe('b');
    expect(HEADLINES.a.title).toBe('Bet on what gets proved.');
    expect(HEADLINES.b.title).toBe('Prediction markets for verifiable problems.');
  });

  it('F-171-AC15: the arm is read back from the cookie and tags analytics hits', () => {
    expect(headlineFromDocument('x=1; headline=a; y=2', true)).toBe('a');
    expect(headlineFromDocument('headline=b', true)).toBe('b');
    expect(headlineFromDocument('headline=c', true)).toBeUndefined();
    expect(headlineFromDocument('', true)).toBeUndefined();
    expect(headlineTag('a')).toBe('headline-a');
  });

  it('while the test is paused, everyone sees the default (B) and no hit is tagged', () => {
    expect(HEADLINE_DEFAULT).toBe('b');
    expect(headlineArm(undefined, () => 0.1, false)).toBe('b');
    expect(headlineArm('a', () => 0.1, false)).toBe('b');
    expect(headlineFromDocument('headline=a', false)).toBeUndefined();
  });
});
