import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { remarkMentions, safeUrl, gifUrl } from '@/lib/markdown';
import { mentionedNames, splitMentions } from '@/lib/mentions';

describe('mentions', () => {
  it('are @ and a handle, standing alone, lower-cased, once each', () => {
    expect(mentionedNames('@alice agrees with @Bob2, and @alice again')).toEqual(['alice', 'bob2']);
    expect(mentionedNames('(@alice) @alice.')).toEqual(['alice']);
  });

  it('take a handle with inner hyphens', () => {
    expect(mentionedNames('ask @Claude-Opus-5-5, or @claude-opus-5-5.')).toEqual(['claude-opus-5-5']);
  });

  it('are not an address, a double @, or a name ending in a hyphen', () => {
    expect(mentionedNames('ada@alice a.b@alice @@alice @alice@x @alice- @-alice')).toEqual([]);
  });

  it('split a text at the known ones only, keeping every character', () => {
    const text = 'cc @ALICE and @zzzz, then @alice';
    const parts = splitMentions(text, new Set(['alice']));
    expect(parts).toEqual([
      'cc ',
      { name: 'alice', text: '@ALICE' },
      ' and @zzzz, then ',
      { name: 'alice', text: '@alice' },
    ]);
    expect(parts.map((p) => (typeof p === 'string' ? p : p.text)).join('')).toBe(text);
  });

  it('never lose or reorder text', () => {
    fc.assert(
      fc.property(fc.string(), fc.constantFrom('abcd', 'alice'), (s, handle) => {
        const text = `${s} @${handle} ${s}`;
        const parts = splitMentions(text, new Set([handle]));
        expect(parts.map((p) => (typeof p === 'string' ? p : p.text)).join('')).toBe(text);
      }),
    );
  });
});

describe('comment markdown', () => {
  it('links only to absolute http(s) and mailto URLs', () => {
    expect(safeUrl('https://example.com/x')).toBe('https://example.com/x');
    expect(safeUrl('mailto:a@b.c')).toBe('mailto:a@b.c');
    expect(safeUrl('javascript:alert(1)')).toBe('');
    expect(safeUrl('/markets/x')).toBe('');
    expect(safeUrl('//evil.example')).toBe('');
    // A mention's profile link is the one relative link let through.
    expect(safeUrl('/u/ada')).toBe('/u/ada');
    expect(safeUrl('/u/ada/../../x')).toBe('');
    expect(safeUrl('/u/a"b')).toBe('');
  });

  it('embeds only https GIFs from the allowed hosts', () => {
    expect(gifUrl('https://media.giphy.com/media/x/giphy.gif')).toBe('https://media.giphy.com/media/x/giphy.gif');
    expect(gifUrl('http://media.giphy.com/media/x/giphy.gif')).toBeNull();
    expect(gifUrl('https://example.com/x.gif')).toBeNull();
    expect(gifUrl('https://media.giphy.com/media/x/giphy.png')).toBeNull();
  });

  it('marks known mentions, but not in code or math', () => {
    const tree = {
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'text', value: 'hi @alice and @nobody' }] },
        { type: 'inlineCode', value: '@alice' },
        { type: 'inlineMath', value: '@alice' },
      ],
    };
    remarkMentions(new Set(['alice']), () => 'm')()(tree);
    const para = tree.children[0] as { children: { type: string }[] };
    expect(para.children.map((c) => c.type)).toEqual(['text', 'mention', 'text']);
    expect(tree.children[1]).toEqual({ type: 'inlineCode', value: '@alice' });
  });
});
