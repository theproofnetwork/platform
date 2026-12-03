import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Markdown } from '@/components/Markdown';
import { MarkdownEditor } from '@/components/MarkdownEditor';
import { applyFormat, formatForKey, type Edit, type Format } from '@/lib/markdown-wrap';

/**
 * Issue #226: a Markdown and TeX toolbar over the comment and description boxes. The text and the selection are
 * written in one string: «…» is the selection, ¦ a caret. `run('bold', 'a «b» c')` is what the Bold button does.
 */
function parse(s: string): { text: string; start: number; end: number } {
  const caret = s.indexOf('¦');
  if (caret !== -1) return { text: s.replace('¦', ''), start: caret, end: caret };
  const start = s.indexOf('«');
  const end = s.indexOf('»') - 1;
  return { text: s.replace('«', '').replace('»', ''), start, end };
}

function show({ text, start, end }: Edit): string {
  return start === end
    ? `${text.slice(0, start)}¦${text.slice(start)}`
    : `${text.slice(0, start)}«${text.slice(start, end)}»${text.slice(end)}`;
}

const run = (format: Format, s: string): string => {
  const { text, start, end } = parse(s);
  return show(applyFormat(format, text, start, end));
};

/** What the page shows for `markdown`: the HTML of the same renderer comments and descriptions use. */
const html = (markdown: string) => renderToStaticMarkup(createElement(Markdown, null, markdown));

describe('a Markdown and TeX toolbar (#226)', () => {
  it('F-226-AC1: each button wraps the selection and keeps the words selected', () => {
    expect(run('bold', 'say «hi» now')).toBe('say **«hi»** now');
    expect(run('italic', 'say «hi» now')).toBe('say *«hi»* now');
    expect(run('code', 'say «hi()» now')).toBe('say `«hi()»` now');
    expect(run('math', 'let «x^2» be')).toBe('let $«x^2»$ be');
    // A link: the words become its text and the caret waits in the address; an address becomes the target.
    expect(run('link', 'see «the paper» here')).toBe('see [the paper](¦) here');
    expect(run('link', 'see «https://a.example/x» here')).toBe('see [¦](https://a.example/x) here');
    // A span holding a backtick needs a longer fence, and a backtick at its edge a space off the fence.
    expect(run('code', '«a`b»')).toBe('``«a`b»``');
    expect(run('code', '«x`»')).toBe('`` «x`» ``');
    expect(run('code', '«`a`»')).toBe('«a»');
    // Stacked: bold on italic is `***x***`.
    expect(run('bold', '*«x»*')).toBe('***«x»***');
    expect(run('italic', '**«x»**')).toBe('***«x»***');
  });

  it('F-226-AC1: whitespace at the edges of the selection stays outside the markers; a backwards selection works', () => {
    expect(run('bold', 'a «word » b')).toBe('a **«word»**  b');
    expect(run('italic', 'a « word» b')).toBe('a  *«word»* b');
    expect(run('bold', 'a« »b')).toBe('a **¦**b');
    const { text } = parse('say hi now');
    expect(applyFormat('bold', text, 7, 4)).toEqual(applyFormat('bold', text, 4, 7));
    expect(applyFormat('bold', text, -5, 999).text).toBe('**say hi now**');
  });

  it('F-226-AC2: with nothing selected, the markers go in and the caret between them', () => {
    expect(run('bold', 'a ¦ b')).toBe('a **¦** b');
    expect(run('italic', 'a ¦ b')).toBe('a *¦* b');
    expect(run('code', 'a ¦ b')).toBe('a `¦` b');
    expect(run('math', 'a ¦ b')).toBe('a $¦$ b');
    expect(run('link', 'a ¦ b')).toBe('a [¦]() b');
    expect(run('display-math', '¦')).toBe('$$\n¦\n$$');
    expect(run('quote', '¦')).toBe('> ¦');
    expect(run('bullets', '¦')).toBe('- ¦');
    expect(run('numbers', '¦')).toBe('1. ¦');
    expect(run('bold', '¦')).toBe('**¦**');
  });

  it('F-226-AC3: pressed again, a button takes its markers off (outside the selection, inside it, or around the caret)', () => {
    for (const [format, mark] of [
      ['bold', '**'],
      ['italic', '*'],
      ['code', '`'],
      ['math', '$'],
    ] as const) {
      expect(run(format, `a ${mark}«x»${mark} b`)).toBe('a «x» b');
      expect(run(format, `a «${mark}x${mark}» b`)).toBe('a «x» b');
      expect(run(format, `a ${mark}¦${mark} b`)).toBe('a ¦ b');
    }
    // The marks across the edge of the selection.
    expect(run('bold', '*«*bold*»*')).toBe('«bold»');
    // Only the one that was pressed comes off.
    expect(run('bold', '***«x»***')).toBe('*«x»*');
    expect(run('italic', '***«x»***')).toBe('**«x»**');
    expect(run('italic', '*«x»*')).toBe('«x»');
    // `**x**` is bold: Italic adds to it, it does not take a star off.
    expect(run('italic', '**«x»**')).not.toBe('*«x»*');
    // A longer fence comes off whole, and `$$x$$` written by hand is inline math to the button.
    expect(run('code', '``«a`b»``')).toBe('«a`b»');
    expect(run('math', '$$«x»$$')).toBe('$«x»$');
    // Nothing but marks selected has no words to unwrap: they are wrapped like any text.
    expect(run('bold', '«****»')).toBe('**«****»**');
    // Not on: marks on one side only.
    expect(run('bold', '**«x»')).toBe('****«x»**');
  });

  it('F-226-AC4: Link takes a link off when the selection is in one, and keeps images alone', () => {
    expect(run('link', 'a «[words](https://a.example)» b')).toBe('a «words» b');
    expect(run('link', 'a [«words»](https://a.example) b')).toBe('a «words» b');
    expect(run('link', 'a [wo¦rds](https://a.example) b')).toBe('a «words» b');
    // The caret right after the opening mark, in the address: also in the link.
    expect(run('link', 'a [words](¦https://a.example) b')).toBe('a «words» b');
    // The address that was wrapped comes back as it was, and an empty link goes.
    expect(run('link', '[¦](https://a.example/x)')).toBe('«https://a.example/x»');
    expect(run('link', 'a [¦]() b')).toBe('a ¦ b');
    // A caret just outside a link is not in it.
    expect(run('link', '¦[a](https://a.example)')).toBe('[¦]()[a](https://a.example)');
    expect(run('link', '[a](https://a.example)¦')).toBe('[a](https://a.example)[¦]()');
    // An image is not a link: its alt text is not taken for a link's words.
    expect(run('link', '![«alt»](https://media.giphy.com/x.gif)').startsWith('![')).toBe(true);
    expect(run('link', '![«alt»](https://media.giphy.com/x.gif)')).toContain('(https://media.giphy.com/x.gif)');
  });

  it('F-226-AC5: a selection over several lines becomes list items, one per line, blank lines left blank', () => {
    expect(run('bullets', '«one\ntwo\nthree»')).toBe('«- one\n- two\n- three»');
    expect(run('numbers', '«one\ntwo\nthree»')).toBe('«1. one\n2. two\n3. three»');
    // Whole lines are taken, however much of them is selected; the lines around are left alone.
    expect(run('bullets', 'x\non«e\ntw»o\ny')).toBe('x\n«- one\n- two»\ny');
    // The gaps between paragraphs stay gaps, and the numbers go on across them.
    expect(run('numbers', '«a\n\nb\n\nc»')).toBe('«1. a\n\n2. b\n\n3. c»');
    expect(run('quote', '«a\n\nb»')).toBe('«> a\n>\n> b»');
    // A selection that ends at the start of a line does not take that line.
    expect(run('bullets', '«a\nb\n»c')).toBe('«- a\n- b»\nc');
    // Indented items stay at their depth; a `**bold**` line or a rule is not taken for a bullet.
    expect(run('bullets', '«  a\n  b»')).toBe('«  - a\n  - b»');
    expect(run('bullets', '«**b** x\n---»')).toBe('«- **b** x\n- ---»');
  });

  it('F-226-AC5: pressed again, the list or quote goes; the other kind of list is changed over, not nested', () => {
    expect(run('bullets', '«- one\n- two»')).toBe('«one\ntwo»');
    expect(run('numbers', '«1. one\n2. two»')).toBe('«one\ntwo»');
    expect(run('quote', '«> one\n>\n> two»')).toBe('«one\n\ntwo»');
    expect(run('numbers', '«- a\n- b»')).toBe('«1. a\n2. b»');
    expect(run('bullets', '«1. a\n2. b»')).toBe('«- a\n- b»');
    // A quote that only some lines are in takes the rest in rather than nesting.
    expect(run('quote', '«> a\nb»')).toBe('«> a\n> b»');
    // A list with a gap: all its items are bullets, so the gap does not stop it from coming off.
    expect(run('bullets', '«- a\n\n- b»')).toBe('«a\n\nb»');
  });

  it('F-226-AC6: the caret stays in the words on its line, whatever is put before them', () => {
    expect(run('bullets', 'hello¦')).toBe('- hello¦');
    expect(run('bullets', 'hel¦lo')).toBe('- hel¦lo');
    expect(run('quote', '¦hello')).toBe('> ¦hello');
    expect(run('numbers', 'a\nhel¦lo\nb')).toBe('a\n1. hel¦lo\nb');
    expect(run('bullets', '- hel¦lo')).toBe('hel¦lo');
    expect(run('quote', '>¦ hello')).toBe('¦hello');
    expect(run('quote', '> ¦')).toBe('¦');
    expect(run('bullets', '- ¦')).toBe('¦');
  });

  it('F-226-AC7: display math and several lines of code go on lines of their own, and come off again', () => {
    expect(run('display-math', '«x^2»')).toBe('$$\n«x^2»\n$$');
    expect(run('display-math', 'a\n«x^2»\nb')).toBe('a\n$$\n«x^2»\n$$\nb');
    // In a sentence the words before and after it go to lines of their own.
    expect(run('display-math', 'so «x» holds')).toBe('so\n$$\n«x»\n$$\nholds');
    expect(run('display-math', 'so ¦ holds')).toBe('so\n$$\n¦\n$$\nholds');
    expect(run('display-math', '$$\n«x»\n$$')).toBe('«x»');
    expect(run('display-math', 'a\n$$\n¦\n$$\nb')).toBe('a\n¦\nb');
    expect(run('display-math', '«$$\nx\ny\n$$»')).toBe('«x\ny»');
    expect(run('code', '«let a := 1\nlet b := 2»')).toBe('```\n«let a := 1\nlet b := 2»\n```');
    expect(run('code', '```\n«let a := 1\nlet b := 2»\n```')).toBe('«let a := 1\nlet b := 2»');
    // A fence with a language name is a fence.
    expect(run('code', '```lean\n«a\nb»\n```')).toBe('«a\nb»');
    // One line stays a span, even when the line has its newline in the selection.
    expect(run('code', 'x «y\n»z')).toBe('x `«y»`\nz');
  });

  it('F-226-AC8: each button, pressed twice, gives the text back (a caret, a word, several lines)', () => {
    const formats: Format[] = ['bold', 'italic', 'code', 'link', 'quote', 'bullets', 'numbers', 'math', 'display-math'];
    const starts = ['a ¦ b', 'a «word» b', '«one\ntwo»', '«x^2»', '¦', 'x\n«y»\nz', '«https://a.example/x»'];
    for (const format of formats) {
      for (const start of starts) {
        const once = parse(run(format, start));
        const twice = applyFormat(format, once.text, once.start, once.end);
        const from = parse(start);
        // Back to the words, not necessarily the same caret. Display math in a line breaks the line, so there only
        // the words are the same.
        const same = (t: string) => (format === 'display-math' ? t.replace(/\s+/g, ' ') : t);
        expect(same(twice.text), `${format} twice on ${JSON.stringify(start)}`).toBe(same(from.text));
      }
    }
  });

  it('F-226-AC8: whatever the text and the selection, it never throws and the new selection lies in the new text', () => {
    const formats: Format[] = ['bold', 'italic', 'code', 'link', 'quote', 'bullets', 'numbers', 'math', 'display-math'];
    const texts = [
      '',
      'a',
      ' ',
      '\n',
      '\n\n',
      '**',
      '***x***',
      '$$',
      '$$\n$$',
      '```',
      '[]()',
      '![a](b)',
      'a\n\nb',
      '- a\n1. b\n> c\n',
    ];
    for (const format of formats) {
      for (const text of texts) {
        for (let start = 0; start <= text.length; start++) {
          for (let end = 0; end <= text.length; end++) {
            const edit = applyFormat(format, text, start, end);
            const where = `${format} on ${JSON.stringify(text)} at ${start}-${end}`;
            expect(edit.start, where).toBeGreaterThanOrEqual(0);
            expect(edit.start, where).toBeLessThanOrEqual(edit.end);
            expect(edit.end, where).toBeLessThanOrEqual(edit.text.length);
          }
        }
      }
    }
  });

  it('F-226-AC9: Ctrl/Cmd+B, I and K are bold, italic and link, in either case; no other key is', () => {
    expect(formatForKey('b')).toBe('bold');
    expect(formatForKey('B')).toBe('bold');
    expect(formatForKey('i')).toBe('italic');
    expect(formatForKey('k')).toBe('link');
    expect(formatForKey('K')).toBe('link');
    for (const key of ['a', 'x', 'Enter', 'Control', '', 'toString', '__proto__']) expect(formatForKey(key)).toBeNull();
  });

  it('F-226-AC10: what each button writes is what the page draws', () => {
    // The caret is where the next keystroke goes: type there, and the result is the thing the button stands for.
    const typed = (format: Format, start: string, typing: string) => {
      const edit = parse(run(format, start));
      return html(edit.text.slice(0, edit.start) + typing + edit.text.slice(edit.start));
    };
    expect(typed('bold', '¦', 'strong')).toContain('<strong>strong</strong>');
    expect(typed('italic', '¦', 'slanted')).toContain('<em>slanted</em>');
    expect(typed('code', '¦', 'f(x)')).toContain('<code>f(x)</code>');
    expect(html(run('bold', 'a «b» c').replace(/[«»]/g, ''))).toContain('<strong>b</strong>');
    expect(typed('link', 'the «paper»', 'https://a.example/x')).toMatch(
      /<a href="https:\/\/a\.example\/x"[^>]*>paper<\/a>/,
    );
    expect(typed('quote', '¦', 'said')).toContain('<blockquote>');
    expect(typed('bullets', '«a\nb»', '')).toMatch(/<ul>\s*<li>a<\/li>\s*<li>b<\/li>\s*<\/ul>/);
    expect(typed('numbers', '«a\nb»', '')).toMatch(/<ol>\s*<li>a<\/li>\s*<li>b<\/li>\s*<\/ol>/);
    // Inline math is drawn inside the line, display math as a block of its own.
    const inline = typed('math', 'let ¦ be', 'x^2');
    expect(inline).toContain('class="katex"');
    expect(inline).not.toContain('class="katex-display"');
    expect(typed('display-math', '¦', '\\int_0^1 x\\,dx')).toContain('class="katex-display"');
    expect(typed('display-math', 'so «x» holds', '')).toContain('class="katex-display"');
    expect(typed('code', '«a\nb»', '')).toMatch(/<pre><code>a\nb\n<\/code><\/pre>/);
  });

  it('F-226-AC11: the description still renders $x^2$ and $$\\int_0^1 x\\,dx$$ (a regression test: it worked before the toolbar)', () => {
    const inline = html('Let $x^2$ be a square.');
    expect(inline).toContain('class="katex"');
    expect(inline).toContain('<annotation encoding="application/x-tex">x^2</annotation>');
    // On one line, `$$…$$` is drawn in the line by remark-math: which is why Display math writes the block form.
    const oneLine = html('$$\\int_0^1 x\\,dx$$');
    expect(oneLine).toContain('<annotation encoding="application/x-tex">\\int_0^1 x\\,dx</annotation>');
    expect(oneLine).not.toContain('katex-error');
    const block = html('$$\n\\int_0^1 x\\,dx\n$$');
    expect(block).toContain('class="katex-display"');
    expect(block).toContain('<annotation encoding="application/x-tex">\\int_0^1 x\\,dx</annotation>');
  });
});

describe('the toolbar on the page (#226)', () => {
  const editor = (props: { preview: boolean; value?: string }) =>
    renderToStaticMarkup(
      createElement(MarkdownEditor, {
        value: props.value ?? 'text',
        onChange: () => {},
        preview: props.preview,
        onPreviewChange: () => {},
        label: 'Description (optional)',
      }),
    );

  it('F-226-AC12: it is a toolbar of real, labelled buttons, with the Edit/Preview toggle on the same row', () => {
    const out = editor({ preview: false });
    expect(out).toContain('role="toolbar"');
    expect(out).toContain('aria-label="Formatting"');
    const buttons = [...out.matchAll(/<button\b[^>]*>.*?<\/button>/g)].map((m) => m[0]);
    // Nine formats and the toggle.
    expect(buttons).toHaveLength(10);
    for (const label of [
      'Bold',
      'Italic',
      'Code',
      'Link',
      'Quote',
      'Bulleted list',
      'Numbered list',
      'Inline math (TeX)',
      'Display math (TeX)',
    ]) {
      expect(out).toContain(`aria-label="${label}"`);
    }
    // Never a submit button: the description is in the create form.
    for (const button of buttons) expect(button).toContain('type="button"');
    expect(buttons.at(-1)).toContain('>Preview</button>');
    expect(buttons.filter((b) => / disabled=""/.test(b))).toHaveLength(0);
    // The shortcuts are announced on the buttons they belong to.
    expect(out).toMatch(/aria-label="Bold"[^>]*aria-keyshortcuts="Control\+B Meta\+B"/);
    expect(out).toContain('<textarea');
    expect(out).toContain('aria-label="Description (optional)"');
  });

  it('F-226-AC12: while previewing the formats are off, the toggle says Edit, and an empty text has nothing to preview', () => {
    const out = editor({ preview: true });
    expect(out).not.toContain('<textarea');
    const buttons = [...out.matchAll(/<button\b[^>]*>.*?<\/button>/g)].map((m) => m[0]);
    expect(buttons.filter((b) => / disabled=""/.test(b))).toHaveLength(9);
    expect(buttons.at(-1)).not.toMatch(/ disabled=""/);
    expect(buttons.at(-1)).toContain('>Edit</button>');
    const empty = [...editor({ preview: false, value: '  ' }).matchAll(/<button\b[^>]*>.*?<\/button>/g)].map(
      (m) => m[0],
    );
    expect(empty.at(-1)).toMatch(/ disabled=""/);
  });

  it('F-226-AC13: both text boxes use it, and neither page keeps a Preview button of its own', () => {
    const comments = readFileSync('src/app/problems/[slug]/Comments.tsx', 'utf8');
    const create = readFileSync('src/app/create/CreateLive.tsx', 'utf8');
    expect(comments).toMatch(/<MarkdownEditor[^>]*onPreviewChange=/s);
    expect(create).toMatch(/<MarkdownEditor[^>]*onPreviewChange=\{setPreview\}/s);
    expect(comments).not.toContain("'Preview'");
    expect(create).not.toContain("'Preview'");
    // The preview is still counted.
    expect(comments).toContain("track('comment_previewed')");
  });
});
