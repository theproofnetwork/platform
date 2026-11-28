import { describe, expect, it, vi } from 'vitest';
import type { Processor } from 'unified';
import { gist, linkTargets, parseMarkdown, parseStorable, plainPreview } from '@/lib/markdown-tree';

/**
 * The parser fails only on text nested thousands of levels deep, and how deep is
 * too deep depends on the runtime's stack: deeper on CI than on a laptop. So here
 * the parser fails on a marker instead, and what happens to such a text is tested
 * the same way everywhere.
 */
const { UNREADABLE } = vi.hoisted(() => ({ UNREADABLE: 'UNREADABLE-TEXT-MARKER' }));

vi.mock('remark-parse', async (importOriginal) => {
  const real = (await importOriginal<{ default: (this: Processor, options?: unknown) => void }>()).default;
  return {
    default: function remarkParseThatFailsOnTheMarker(this: Processor, options?: unknown) {
      real.call(this, options);
      const parse = this.parser as (document: string, file: unknown) => unknown;
      this.parser = ((document: string, file: unknown) => {
        if (document.includes(UNREADABLE)) throw new RangeError('Maximum call stack size exceeded');
        return parse(document, file);
      }) as Processor['parser'];
    },
  };
});

const text = `${UNREADABLE} First line, with [a link](https://a.example/x).\n\nSecond paragraph.`;

describe('a text the parser cannot read', () => {
  it('makes the parser fail, here on purpose, while any other text parses as usual', () => {
    expect(() => parseMarkdown(text)).toThrow(RangeError);
    expect(gist('Plain **text** and [a link](https://a.example/y).')).toBe('Plain text and a link.');
  });

  it('records no links and is refused when written', () => {
    expect(linkTargets(text)).toEqual([]);
    expect(parseStorable(text)).toBeNull();
  });

  it('previews as written instead of failing the page that shows it', () => {
    expect(gist(text)).toBe(`${UNREADABLE} First line, with [a link](https://a.example/x).`);
    expect(plainPreview(text, 200)).toBe(
      `${UNREADABLE} First line, with [a link](https://a.example/x). Second paragraph.`,
    );
    expect(plainPreview(text, 30)).toBe(`${UNREADABLE} First…`);
  });
});
