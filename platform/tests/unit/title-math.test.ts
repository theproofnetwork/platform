import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TitleText } from '@/components/TitleText';
import { plainTitle, titleParts } from '@/lib/title-math';

const render = (title: string) => renderToStaticMarkup(createElement(TitleText, { title }));
const read = (path: string) => readFileSync(path, 'utf8');

/** Issue #265: `$…$` in a problem's title is drawn as maths, as in descriptions. */
describe('maths in titles (#265)', () => {
  it('F-265-AC1: a title’s $…$ is drawn by KaTeX on the problem page, its cards and search results', () => {
    const html = render("Diaz's modulus conjecture: if $|u|$ is algebraic, $e^u$ is transcendental");
    expect(html.match(/class="katex"/g)).toHaveLength(2);
    expect(html).toContain('Diaz&#x27;s modulus conjecture: if ');
    expect(html).not.toContain('$');
    // Where titles are shown: the problem's heading, every card (the home page and search results are cards).
    expect(read('src/app/problems/[slug]/ProblemLive.tsx')).toMatch(
      /<h1[^>]*>\s*<TitleText title=\{problem\.title\} \/>/,
    );
    const cards = read('src/components/cards/Cards.tsx');
    expect(cards.match(/<TitleText title=\{title\} \/>/g)).toHaveLength(2);
  });

  it('F-265-AC2: a title without maths is as before, and a price is not taken for maths', () => {
    expect(render('Infinitude of Wall–Sun–Sun primes')).toBe('Infinitude of Wall–Sun–Sun primes');
    expect(titleParts('Is it worth $5 or $6?')).toEqual([{ text: 'Is it worth $5 or $6?' }]);
    expect(render('Is it worth $5 or $6?')).toBe('Is it worth $5 or $6?');
    expect(titleParts('a $ b $ c')).toEqual([{ text: 'a $ b $ c' }]);
  });

  it('F-265-AC3: TeX that doesn’t parse is shown as written, never an error; nothing links or runs', () => {
    expect(render('Bad $\\frac{1$ here')).toBe('Bad $\\frac{1$ here');
    expect(render('Unknown $\\notacommand x$')).toBe('Unknown $\\notacommand x$');
    const sneaky = render('Click $\\href{javascript:alert(1)}{x}$ now');
    // Drawn as text: no link and no href attribute (the TeX source stays in its annotation, as text).
    expect(sneaky).not.toMatch(/<a\b|\shref=/);
    expect(render('Tags $<script>alert(1)</script>$')).not.toContain('<script>');
  });

  it('F-265-AC4: where only text fits, a readable form without KaTeX markup', () => {
    expect(plainTitle('if $|u|$ is algebraic, $e^u$ is transcendental')).toBe(
      'if |u| is algebraic, e^u is transcendental',
    );
    expect(plainTitle('A rank-$2$ elliptic curve over $\\mathbb{Q}$')).toBe('A rank-2 elliptic curve over ℚ');
    expect(plainTitle('Integer multiplication: $\\kappa=0.0036$')).toBe('Integer multiplication: κ=0.0036');
    expect(plainTitle('The $\\frac 1 3$–$\\frac 2 3$ conjecture')).toBe('The 1/3–2/3 conjecture');
    expect(plainTitle('$2^{p-1} \\equiv 1 \\pmod{p^2}$')).toBe('2^(p-1) ≡ 1 (mod p^2)');
    expect(plainTitle('$\\constructor x$')).toBe('\\constructor x');
    expect(plainTitle('No maths, $5')).toBe('No maths, $5');
    // The page's <title> and share previews, the preview images, mail subjects.
    const page = read('src/app/problems/[slug]/page.tsx');
    expect(page).toContain('const question = plainTitle((await presentProblem(problem)).question);');
    expect(page).toContain('${plainTitle(problem.title)}');
    expect(read('src/app/problems/[slug]/image/route.tsx')).toContain('plainTitle(view.question)');
    expect(read('src/app/comments/[id]/image/route.tsx')).toContain('plainTitle(entry.problem.title)');
  });
});
