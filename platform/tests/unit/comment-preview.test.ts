import { describe, expect, it } from 'vitest';
import { plainPreview } from '@/lib/markdown-tree';

/** Issue #37: a comment's link previews as an image with the start of the comment, as plain text. */
describe('a comment’s preview text', () => {
  it('I37: is plain text on one line, its blocks apart, without code', () => {
    const body =
      '## A sketch\n\nThe **key** step, see [Tao](https://example.com) and P106.\n\n- one\n- two\n\n```lean\ntheorem x : True := trivial\n```\n\nDone';
    expect(plainPreview(body, 500)).toBe('A sketch · The key step, see Tao and P106. one · two · Done');
  });

  it('I37: is cut at a word, with an ellipsis, never past its length', () => {
    const body = 'word '.repeat(100);
    const out = plainPreview(body, 42);
    expect(out.length).toBeLessThanOrEqual(42);
    expect(out).toMatch(/^(word )+word…$/);
    expect(plainPreview('short', 42)).toBe('short');
  });

  it('I37: keeps markup as text: nothing in it is HTML', () => {
    expect(plainPreview('<img src=x onerror=alert(1)> hi', 100)).toBe('hi');
    expect(plainPreview('`<b>`', 100)).toBe('<b>');
  });
});
