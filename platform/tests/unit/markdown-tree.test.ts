import { describe, expect, it } from 'vitest';
import { gist, linkTargets, MAX_MARKDOWN_DEPTH, parseMarkdown, parseStorable, plainPreview } from '@/lib/markdown-tree';

describe('gist: a one-line preview of a comment', () => {
  it('is the first paragraph as plain text, its links reduced to their text', () => {
    expect(gist('[see this](https://x.example/a_(b)) and **bold**\nstill the first paragraph\n\nsecond')).toBe(
      'see this and bold still the first paragraph',
    );
    expect(gist('[a](https://x.example/y "title") <https://x.example/z>')).toBe('a https://x.example/z');
  });

  it('skips list markers, quotes and blank lines, and is empty for an empty text', () => {
    expect(gist('\n\n- item one\n- item two')).toBe('item one');
    expect(gist('> quoted\n\nnext')).toBe('quoted');
    expect(gist('# A heading')).toBe('A heading');
    expect(gist('')).toBe('');
  });
});

describe('previews never fail the page that shows them', () => {
  it('fall back to the text as written when the parser cannot read it', () => {
    const deep = `${'>'.repeat(5_000)} deep`;
    expect(() => parseMarkdown(deep)).toThrow();
    expect(gist(deep)).toBe(deep.slice(0, 200));
    expect(plainPreview(deep, 200).length).toBeLessThanOrEqual(200);
    expect(plainPreview(`first line\n\n${deep}`, 50)).toBe(
      'first line >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>…'.slice(0, 50),
    );
  });
});

describe('linkTargets', () => {
  it('keeps only targets the page links to, in order', () => {
    expect(
      linkTargets('[x](javascript:alert(1)) [y](/relative) <https://a.example/1> [z](mailto:z@example.com)'),
    ).toEqual(['https://a.example/1', 'mailto:z@example.com']);
  });

  it('links bare URLs only on hosts with a dot, as GFM says; written links on any host', () => {
    expect(linkTargets('http://localhost:3000/a https://a.example/b [c](http://localhost:3000/c)')).toEqual([
      'https://a.example/b',
      'http://localhost:3000/c',
    ]);
  });

  it('never throws, even on nesting thousands of levels deep', () => {
    // Whether the parser gets that deep depends on the runtime's stack: either the link or nothing.
    const targets = linkTargets(`${'>'.repeat(5_000)} https://a.example/deep`);
    expect([[], ['https://a.example/deep']]).toContainEqual(targets);
  });
});

describe('parseStorable: how deeply a stored text may nest', () => {
  it('takes ordinary nesting and refuses more than MAX_MARKDOWN_DEPTH', () => {
    expect(parseStorable(`${'> '.repeat(20)}deep, but fine`)).not.toBeNull();
    expect(parseStorable(`${'> '.repeat(MAX_MARKDOWN_DEPTH)}too deep`)).toBeNull();
    expect(parseStorable(`${'>'.repeat(5_000)} far too deep`)).toBeNull();
  });
});
