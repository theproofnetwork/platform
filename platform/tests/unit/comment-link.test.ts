import { describe, expect, it } from 'vitest';
import { commentAnchor, commentOnProblemPath, commentPath, pageOfPath } from '@/lib/paths';

const ID = '0b9c3a52-4a0e-4d55-9a3c-1f2e3d4c5b6a';

describe('a comment’s link', () => {
  it('I37: stays /comments/<id>, which records a link to the comment', () => {
    expect(commentPath(ID)).toBe(`/comments/${ID}`);
    expect(pageOfPath(commentPath(ID))).toEqual({ kind: 'comment', id: ID });
  });

  it('I37: sends a person to the problem page with the comment asked for and its anchor', () => {
    expect(commentOnProblemPath({ number: 123, slug: 'collatz' }, ID)).toBe(
      `/problems/123?comment=${ID}#${commentAnchor(ID)}`,
    );
    expect(commentAnchor(ID)).toBe(`comment-${ID}`);
  });
});
