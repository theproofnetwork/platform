import { describe, expect, it } from 'vitest';
import { FOLD_BELOW, scoreChange, scoreText, startsFolded, toggleVote, voteScore } from '@/lib/comment-votes';

describe('comment votes (#365)', () => {
  it('F-365-fold: a comment starts folded when its score is below -5, and not before', () => {
    expect(FOLD_BELOW).toBe(-5);
    expect(startsFolded(-6)).toBe(true);
    expect(startsFolded(-100)).toBe(true);
    // The line is strict: -5 is still shown.
    expect(startsFolded(-5)).toBe(false);
    expect(startsFolded(-1)).toBe(false);
    expect(startsFolded(0)).toBe(false);
    expect(startsFolded(40)).toBe(false);
  });

  it('F-365-fold: a removed comment never starts folded, whatever its score was', () => {
    expect(startsFolded(-6, true)).toBe(false);
    expect(startsFolded(-6, false)).toBe(true);
  });

  it('F-365-score: changing a vote moves the score by the difference', () => {
    expect(scoreChange(0, 1)).toBe(1);
    expect(scoreChange(0, -1)).toBe(-1);
    // Up to down is two less, down to up two more.
    expect(scoreChange(1, -1)).toBe(-2);
    expect(scoreChange(-1, 1)).toBe(2);
    // Taking a vote back undoes it.
    expect(scoreChange(1, 0)).toBe(-1);
    expect(scoreChange(-1, 0)).toBe(1);
    expect(scoreChange(1, 1)).toBe(0);
    expect(scoreChange(0, 0)).toBe(0);
    expect(voteScore(10, 0, 1)).toBe(11);
    expect(voteScore(-5, 1, -1)).toBe(-7);
  });

  it('F-365-arrows: the same arrow again takes the vote back; the other changes it', () => {
    expect(toggleVote(0, 1)).toBe(1);
    expect(toggleVote(0, -1)).toBe(-1);
    expect(toggleVote(1, 1)).toBe(0);
    expect(toggleVote(-1, -1)).toBe(0);
    expect(toggleVote(1, -1)).toBe(-1);
    expect(toggleVote(-1, 1)).toBe(1);
  });

  it('F-365-score: the score is written with a real minus sign, never "-0"', () => {
    expect(scoreText(0)).toBe('0');
    expect(scoreText(12)).toBe('12');
    expect(scoreText(-7)).toBe('−7');
    expect(scoreText(-0)).toBe('0');
  });
});
