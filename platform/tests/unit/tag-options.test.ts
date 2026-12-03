import { describe, expect, it } from 'vitest';
import { tagOptions } from '@/lib/tag-options';

/** Issue #336: the options of the home page's Tag filter. */

const counts = [
  { tag: 'number theory', problems: 7 },
  { tag: 'analysis', problems: 3 },
];

describe('the options of the Tag filter (#336)', () => {
  it('F-336-AC11: each tag is an option with its count after it, in the order given', () => {
    expect(tagOptions([], counts)).toEqual([
      { value: 'number theory', label: 'number theory', hint: '7' },
      { value: 'analysis', label: 'analysis', hint: '3' },
    ]);
    expect(tagOptions([], [])).toEqual([]);
  });

  it('F-336-AC11: a chosen tag that is listed is not added again', () => {
    expect(tagOptions(['analysis'], counts, '0')).toHaveLength(2);
  });

  it('F-336-AC11: a chosen tag that is not listed comes first, with the count it is given, or none', () => {
    expect(tagOptions(['old link'], counts)[0]).toEqual({ value: 'old link', label: 'old link' });
    expect(tagOptions(['old link', 'other'], counts, '0').slice(0, 2)).toEqual([
      { value: 'old link', label: 'old link', hint: '0' },
      { value: 'other', label: 'other', hint: '0' },
    ]);
    // Nothing left under the filter: the chosen tags are all there is.
    expect(tagOptions(['a', 'b'], [], '0')).toEqual([
      { value: 'a', label: 'a', hint: '0' },
      { value: 'b', label: 'b', hint: '0' },
    ]);
  });
});
