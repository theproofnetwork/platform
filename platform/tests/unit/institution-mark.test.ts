import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { InstitutionsTable, type InstitutionColumn } from '@/app/institutions/InstitutionsTable';
import { InstitutionMark, MARK_SIZE } from '@/components/InstitutionMark';
import { institutionLogoPath, markFor, monogram } from '@/lib/institution-mark';
import type { InstitutionRow } from '@/lib/institutions';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push() {} }), usePathname: () => '/institutions' }));

/** The mark beside an institution's name: a grey monogram made from the name, and the slot a logo can fill. */

describe('the monogram of an institution’s name', () => {
  it('I-mark-1: the first letters of the first two words, in capitals', () => {
    expect(monogram('ETH Zurich')).toBe('EZ');
    expect(monogram('Johns Hopkins University')).toBe('JH');
    expect(monogram('Example University')).toBe('E');
    expect(monogram('stanford research institute')).toBe('SR');
    expect(monogram('Max-Planck-Institut für Mathematik')).toBe('MP');
  });

  it('I-mark-2: small words of English, German and French carry no initial', () => {
    expect(monogram('University of Oxford')).toBe('O');
    expect(monogram('The Alan Turing Institute')).toBe('AT');
    expect(monogram('Institute for Advanced Study')).toBe('IA');
    expect(monogram('Rensselaer Polytechnic and the Arts')).toBe('RP');
    expect(monogram('Hochschule für Technik und Wirtschaft')).toBe('HT');
    expect(monogram('Technische Universität der Stadt')).toBe('TS');
    expect(monogram('École de technologie supérieure')).toBe('ÉT');
    expect(monogram('Université de Paris')).toBe('P');
    expect(monogram('Centre pour la science')).toBe('CS');
    expect(monogram('Humboldt-Universität zu Berlin')).toBe('HB');
  });

  it('I-mark-3: "University" in three languages is skipped only if another word is left', () => {
    expect(monogram('University of California, Berkeley')).toBe('CB');
    expect(monogram('Technische Universität München')).toBe('TM');
    expect(monogram('Université Paris-Saclay')).toBe('PS');
    expect(monogram('University')).toBe('U');
    expect(monogram('The University')).toBe('U');
    expect(monogram('Universität')).toBe('U');
    expect(monogram('Université')).toBe('U');
  });

  it('I-mark-4: one all-caps word of 2 to 4 letters is its own monogram, kept to three letters', () => {
    expect(monogram('MIT')).toBe('MIT');
    expect(monogram('ETH')).toBe('ETH');
    expect(monogram('KU')).toBe('KU');
    expect(monogram('EPFL')).toBe('EPF');
    expect(monogram('CERN')).toBe('CER');
    expect(monogram('The MIT')).toBe('MIT');
    expect(monogram('University of ETH')).toBe('ETH');
    // With another word the acronym is only an initial: "MIT Media Lab", "TU Wien".
    expect(monogram('MIT Media Lab')).toBe('MM');
    expect(monogram('TU Wien')).toBe('TW');
    // Not an acronym: too long, or not all capitals.
    expect(monogram('HARVARD')).toBe('H');
    expect(monogram('Mit')).toBe('M');
    expect(monogram('A')).toBe('A');
  });

  it('I-mark-5: a word that is also a small word still stands alone as an acronym', () => {
    expect(monogram('AU')).toBe('AU');
    expect(monogram('IN')).toBe('IN');
    expect(monogram('of')).toBe('O');
    expect(monogram('The And')).toBe('T');
  });

  it('I-mark-6: accents decide nothing about the choice, and the letter keeps its own', () => {
    expect(monogram('Zürich Institut')).toBe('ZI');
    expect(monogram('Épitech')).toBe('É');
    expect(monogram('Österreichische Akademie der Wissenschaften')).toBe('ÖA');
    expect(monogram('Für Wissenschaft')).toBe('W');
    expect(monogram('FÜR Wissenschaft')).toBe('W');
    expect(monogram('Ångström Laboratory')).toBe('ÅL');
    // A decomposed accent (e + combining acute) is kept with its letter; "ß" is one letter, not "SS".
    expect(monogram('École Normale')).toBe('ÉN');
    expect(monogram('ßtest')).toBe('S');
    expect(Array.from(monogram('ßtest'))).toHaveLength(1);
  });

  it('I-mark-7: an apostrophe does not make a word: l’École, Women’s College, d’Alembert', () => {
    expect(monogram('l’École Polytechnique')).toBe('ÉP');
    expect(monogram("L'Oréal Research")).toBe('OR');
    expect(monogram("Women's College")).toBe('WC');
    expect(monogram("Institut d'Alembert")).toBe('IA');
  });

  it('I-mark-8: names in other scripts give their first letters; a letter is a code point, not half a pair', () => {
    expect(monogram('東京大学')).toBe('東');
    expect(monogram('Московский государственный университет')).toBe('МГ');
    expect(monogram('جامعة القاهرة')).toBe('جا');
    expect(monogram('北京大学 Peking University')).toBe('北P');
    // Letters outside the BMP are one letter.
    expect(monogram('𝒜 𝒷 Institute')).toBe('𝒜𝒷');
    expect(Array.from(monogram('𠮷野家')).length).toBe(1);
  });

  it('I-mark-9: never empty and never "?": a name with no letters falls back to its first digit, else "•"', () => {
    expect(monogram('')).toBe('•');
    expect(monogram('   ')).toBe('•');
    expect(monogram('42')).toBe('4');
    expect(monogram('42 School')).toBe('S');
    expect(monogram('---')).toBe('•');
    expect(monogram('?')).toBe('•');
    expect(monogram('the of and')).toBe('T');
    for (const name of ['', ' ', '?', '()', '1', 'x', 'The', 'de', '😀', 'ETH Zurich']) {
      const m = monogram(name);
      expect(m).not.toBe('');
      expect(m).not.toBe('?');
    }
  });

  it('I-mark-10: a very long name is cheap and gives at most three letters', () => {
    const long = `${'Institute '.repeat(20_000)}End`;
    const t = Date.now();
    expect(monogram(long)).toBe('II');
    expect(monogram('a'.repeat(100_000))).toBe('A');
    expect(monogram('Z'.repeat(100_000))).toBe('Z');
    expect(Date.now() - t).toBeLessThan(2000);
    expect(Array.from(monogram('Verylongwordwithoutanyspaces '.repeat(1000))).length).toBeLessThanOrEqual(3);
  });

  it('I-mark-11: the same name always gives the same letters', () => {
    for (const name of ['ETH Zurich', 'Example University', '東京大学', ''])
      expect(monogram(name)).toBe(monogram(name));
  });
});

describe('the slot a logo can fill', () => {
  it('I-mark-12: a name without a logo in the cache is a monogram, today every name', () => {
    expect(markFor('ETH Zurich')).toEqual({ kind: 'monogram', text: 'EZ' });
    expect(markFor('ETH Zurich', new Set())).toEqual({ kind: 'monogram', text: 'EZ' });
    expect(markFor('ETH Zurich', new Set(['Example University']))).toEqual({ kind: 'monogram', text: 'EZ' });
  });

  it('I-mark-13: a name in the cache is its logo, from this site and never another host', () => {
    const mark = markFor('ETH Zurich', new Set(['ETH Zurich']));
    expect(mark).toEqual({ kind: 'image', src: '/institutions/ETH%20Zurich/logo' });
    expect(institutionLogoPath('A/B & C?')).toBe('/institutions/A%2FB%20%26%20C%3F/logo');
    expect(institutionLogoPath('x')).toMatch(/^\/(?!\/)/);
  });
});

describe('the mark in the page', () => {
  const html = (props: Parameters<typeof InstitutionMark>[0]) =>
    renderToStaticMarkup(createElement(InstitutionMark, props));

  it('I-mark-14: it is decoration: aria-hidden, not selectable, grey, with the letters as its text', () => {
    const out = html({ name: 'ETH Zurich' });
    expect(out).toContain('aria-hidden="true"');
    expect(out).toContain('data-institution-mark="monogram"');
    expect(out).toContain('select-none');
    expect(out).toContain('bg-highlight');
    expect(out).toContain('text-muted');
    expect(out).toContain('border-rule');
    expect(out.replace(/<[^>]*>/g, '')).toBe('EZ');
    // No picture and no address: nothing to request.
    expect(out).not.toMatch(/<img|src=|href=/);
  });

  it('I-mark-15: a fixed box, 16 px in a table and 28 px in a heading, so nothing moves', () => {
    expect(html({ name: 'ETH Zurich' })).toContain('width:16px;height:16px');
    expect(html({ name: 'ETH Zurich', size: MARK_SIZE.heading })).toContain('width:28px;height:28px');
    expect(MARK_SIZE).toEqual({ row: 16, heading: 28 });
  });

  it('I-mark-16: a logo in the cache is a small grey image from this site, with no alt text of its own', () => {
    const out = html({ name: 'ETH Zurich', logos: new Set(['ETH Zurich']) });
    expect(out).toContain('data-institution-mark="image"');
    expect(out).toContain('src="/institutions/ETH%20Zurich/logo"');
    expect(out).toContain('alt=""');
    expect(out).toContain('grayscale');
    expect(out).toContain('aria-hidden="true"');
    expect(out).toContain('width="16"');
    expect(out).not.toContain('http');
  });

  it('I-mark-20: a logo is grey and gets its colours back on hover or focus within the group, with a short transition', () => {
    const img = html({ name: 'ETH Zurich', logos: new Set(['ETH Zurich']) }).match(/<img[^>]*>/)![0];
    const classes = new Set(/class="([^"]*)"/.exec(img)![1].split(/\s+/));
    for (const c of [
      'grayscale',
      'group-hover:grayscale-0',
      'group-focus-within:grayscale-0',
      'group-hover:opacity-100',
      'group-focus-within:opacity-100',
      'transition',
      'duration-150',
      'motion-reduce:transition-none',
    ]) {
      expect(classes.has(c), c).toBe(true);
    }
    // The file is the cached one, unchanged: the colour is CSS only.
    expect(img).toContain('src="/institutions/ETH%20Zurich/logo"');
  });

  it('I-mark-21: a monogram stays grey: no hover classes, no transition', () => {
    const out = html({ name: 'ETH Zurich' });
    expect(out).not.toMatch(/group-hover|group-focus-within|grayscale|transition/);
    // The same with `colorful`: a monogram is one look.
    expect(html({ name: 'ETH Zurich', colorful: true })).toBe(out);
  });

  it('I-mark-22: on the institution’s own page the logo is always in colour: no filter, no dimming, no hover classes', () => {
    const out = html({
      name: 'ETH Zurich',
      size: MARK_SIZE.heading,
      logos: new Set(['ETH Zurich']),
      colorful: true,
    });
    const img = out.match(/<img[^>]*>/)![0];
    expect(img).toContain('src="/institutions/ETH%20Zurich/logo"');
    expect(img).toContain('width="28"');
    expect(img).not.toMatch(/grayscale|opacity|group-|transition/);
    // Still decoration, in a fixed box.
    expect(out).toContain('aria-hidden="true"');
    expect(out).toContain('width:28px;height:28px');
    // Without it, rows, the comparison and the ranking keep the grey one.
    expect(html({ name: 'ETH Zurich', size: MARK_SIZE.heading, logos: new Set(['ETH Zurich']) })).toContain(
      'grayscale',
    );
  });
});

describe('the institutions table', () => {
  const columns: InstitutionColumn[] = [
    { sort: 'total', phrase: 'total gain', label: 'Total gain', title: 't' },
    { sort: 'average', phrase: 'average gain per trader', label: 'Average gain', title: 'a' },
    { sort: 'proofs', phrase: 'accepted proofs', label: 'Proofs', title: 'p' },
  ];
  const row = (rank: number, name: string): InstitutionRow => ({
    rank,
    name,
    traders: 3,
    gainMicro: 1_000_000n,
    averageGainMicro: 300_000n,
    proofs: 2,
    volumeMicro: 5_000_000n,
  });
  const rows = [row(1, 'ETH Zurich'), row(2, 'Example University'), row(3, 'MIT')];
  const table = (over: Partial<Parameters<typeof InstitutionsTable>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(InstitutionsTable, {
        rows,
        columns,
        sort: 'total',
        order: 'desc',
        yours: null,
        href: () => '/institutions',
        ...over,
      }),
    );

  it('I-mark-17: one mark per row, left of the name, and the name stays the link', () => {
    const out = table();
    expect(out.match(/data-institution-mark/g)).toHaveLength(3);
    for (const [name, letters] of [
      ['ETH Zurich', 'EZ'],
      ['Example University', 'E'],
      ['MIT', 'MIT'],
    ]) {
      const link = `<a class="hover:underline max-sm:-my-2.5 max-sm:py-2.5" href="/institutions/${encodeURIComponent(name)}">${name}</a>`;
      const at = out.indexOf(link);
      expect(at, `${name} is a link`).toBeGreaterThan(0);
      // The mark comes right before the link, with the letters inside.
      const before = out.slice(0, at);
      expect(before.endsWith(`${letters}</span>`)).toBe(true);
    }
  });

  it('I-mark-18: the marks are hidden from screen readers and the table keeps its rows', () => {
    const out = table({ yours: 'MIT' });
    expect(out.match(/<tr/g)).toHaveLength(4); // header + 3
    const marks = out.match(/<span aria-hidden="true" data-institution-mark/g) ?? [];
    expect(marks).toHaveLength(3);
    expect(out).toContain('aria-current="true"');
  });

  it('I-mark-19: a logo in the cache replaces the monogram for that row only', () => {
    const out = table({ logos: new Set(['ETH Zurich']) });
    expect(out.match(/data-institution-mark="image"/g)).toHaveLength(1);
    expect(out.match(/data-institution-mark="monogram"/g)).toHaveLength(2);
    expect(out).toContain('src="/institutions/ETH%20Zurich/logo"');
  });
});
