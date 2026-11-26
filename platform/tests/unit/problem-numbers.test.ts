import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Markdown } from '@/components/Markdown';
import { problemPath, problemSharePath } from '@/lib/links';
import { safeUrl } from '@/lib/markdown';
import { problemRefs } from '@/lib/markdown-tree';
import { linkedPages, MAX_LINKS_PER_TEXT } from '@/lib/market-links';
import { pageOfPath } from '@/lib/paths';
import { looksLikeNumber, numberOfRef, shortId, splitProblemRefs } from '@/lib/problem-numbers';

const render = (text: string) => renderToStaticMarkup(createElement(Markdown, null, text));

describe('problem numbers', () => {
  it('I38: are written P<number>, and a ref is a number with or without the P', () => {
    expect(shortId(123)).toBe('P123');
    expect(numberOfRef('123')).toBe(123);
    expect(numberOfRef('P123')).toBe(123);
    expect(numberOfRef('p123')).toBe(123);
    for (const ref of ['0123', 'P', 'collatz', '12a', '99999999999', 'P-1']) expect(numberOfRef(ref)).toBeNull();
  });

  it('I38: a slug may not look like a number', () => {
    for (const slug of ['123', 'p123', 'P7']) expect(looksLikeNumber(slug)).toBe(true);
    for (const slug of ['collatz', 'p-123', '123-problem', 'twin-primes-2']) expect(looksLikeNumber(slug)).toBe(false);
  });

  it('I38: P123 in text is a reference only as a word of its own, with 3 or more digits', () => {
    expect(splitProblemRefs('see P123, and P4567.')).toEqual([
      'see ',
      { number: 123, text: 'P123' },
      ', and ',
      { number: 4567, text: 'P4567' },
      '.',
    ]);
    for (const text of ['step P1', 'P12', 'MP123', 'P123x', 'P0123', '/P123', 'p123', 'P123_4', 'x-P123'])
      expect(splitProblemRefs(text)).toEqual([text]);
  });

  it('I38: the canonical page is /problems/<number>; /p/<slug> is the share link', () => {
    const p = { number: 123, slug: 'collatz' };
    expect(problemPath(p)).toBe('/problems/123');
    expect(problemPath(p, 'collatz-2027')).toBe('/problems/123?market=collatz-2027');
    expect(problemSharePath(p)).toBe('/p/collatz');
    expect(pageOfPath('/problems/123')).toEqual({ kind: 'problem', ref: '123' });
    expect(pageOfPath('/problems/P123')).toEqual({ kind: 'problem', ref: '123' });
    expect(pageOfPath('/p/123')).toEqual({ kind: 'problem', ref: '123' });
    expect(pageOfPath('/p/collatz')).toEqual({ kind: 'problem', ref: 'collatz' });
    expect(pageOfPath('/problems/collatz')).toEqual({ kind: 'problem', ref: 'collatz' });
  });

  it('I38: P123 in Markdown renders as a link to the problem, but not in code, maths or a link', () => {
    expect(render('Builds on P123.')).toContain('<a href="/problems/123">P123</a>');
    expect(render('`P123` and $P123$')).not.toContain('href');
    expect(render('[about P123](https://example.org)')).toContain('<a href="https://example.org"');
    expect(render('[about P123](https://example.org)')).not.toContain('/problems/123');
    // Only digits reach the href: nothing of the text's own.
    expect(render('P123"><script>x</script>')).toContain('<a href="/problems/123">P123</a>&quot;&gt;&lt;script&gt;');
    expect(safeUrl('/problems/123')).toBe('/problems/123');
    expect(safeUrl('/problems/123/../../evil')).toBe('');
  });

  it('I38: P123 in text is recorded as a link to the problem, on any origin, within the cap', () => {
    expect(problemRefs('P123, P123 again, `P456`, [P789](https://x.org), P101')).toEqual([123, 101]);
    expect(linkedPages('Builds on P123.', null).problems).toEqual(['123']);
    expect(linkedPages('P123 and [it](https://qed.test/problems/123)', 'https://qed.test').problems).toEqual(['123']);
    const many = Array.from({ length: MAX_LINKS_PER_TEXT + 5 }, (_, i) => `P${100 + i}`).join(' ');
    expect(linkedPages(`${many} https://qed.test/problems/x`, 'https://qed.test').problems).toHaveLength(
      MAX_LINKS_PER_TEXT,
    );
  });
});
