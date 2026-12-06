import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  checkIcon,
  ICON_MAX_BYTES,
  iconCandidates,
  icoLargestPng,
  rankIcons,
  sniffIcon,
  svgProblem,
  type IconCandidate,
} from '@/lib/favicon';
import { bitmap, enc, ico, jpeg, png, SVG_INKSCAPE, SVG_OK, webp } from '../fixtures/favicon-fixtures';

/** Finding and vetting a website's icon. */

const BASE = 'https://www.example.edu/en/home/';
const urls = (c: IconCandidate[]) => c.map((x) => x.url);

describe('the icons a page declares', () => {
  it('I-icon-24: icon, shortcut icon and apple-touch-icon links, resolved against the page', () => {
    const html = `<head>
      <link rel="icon" href="/favicon-16.png" sizes="16x16" type="image/png">
      <link rel="shortcut icon" href="favicon.ico">
      <LINK REL="Apple-Touch-Icon" HREF="//cdn.example.edu/touch.png">
      <link rel='icon' href='https://example.edu/logo.svg' type='image/svg+xml'>
      <link rel=icon href=/bare.png sizes=48x48>
    </head>`;
    const found = iconCandidates(html, BASE);
    expect(urls(found)).toEqual([
      'https://www.example.edu/favicon-16.png',
      'https://www.example.edu/en/home/favicon.ico',
      'https://cdn.example.edu/touch.png',
      'https://example.edu/logo.svg',
      'https://www.example.edu/bare.png',
    ]);
    expect(found[0]).toMatchObject({ rel: 'icon', size: 16, type: 'image/png' });
    expect(found[2]).toMatchObject({ rel: 'apple-touch-icon', size: 180 });
    expect(found[4].size).toBe(48);
  });

  it('I-icon-25: sizes: the largest side, "any" for scalable, unknown when absent', () => {
    const found = iconCandidates(
      '<link rel="icon" href="/a.png" sizes="16x16 32x32 48x48"><link rel="icon" href="/b.svg" sizes="any"><link rel="icon" href="/c.png">',
      BASE,
    );
    expect(found.map((c) => c.size)).toEqual([48, 'any', null]);
  });

  it('I-icon-26: other rels, http and data addresses, comments and junk are left out', () => {
    const html = `
      <!-- <link rel="icon" href="/commented.png"> -->
      <link rel="mask-icon" href="/mask.svg">
      <link rel="stylesheet" href="/a.css">
      <link rel="icon" href="http://example.edu/plain-http.png">
      <link rel="icon" href="data:image/png;base64,AAAA">
      <link rel="icon" href="javascript:alert(1)">
      <link rel="icon">
      <link rel="icon" href="https://user:pw@example.edu/creds.png">
      <link rel="icon" href="/ok.png?a=1&amp;b=2#frag">`;
    expect(urls(iconCandidates(html, BASE))).toEqual(['https://www.example.edu/ok.png?a=1&b=2']);
  });

  it('I-icon-27: only the first 150 kB of a page is read', () => {
    const late = `${' '.repeat(ICON_MAX_BYTES + 10)}<link rel="icon" href="/late.png">`;
    expect(iconCandidates(late, BASE)).toEqual([]);
  });
});

describe('which icon is tried first', () => {
  const c = (url: string, over: Partial<IconCandidate> = {}): IconCandidate => ({
    url: `https://example.edu/${url}`,
    rel: 'icon',
    size: null,
    type: null,
    ...over,
  });

  it('I-icon-28: an SVG, then the apple-touch-icon over a 16 px icon, an ICO last', () => {
    const ranked = rankIcons([
      c('favicon.ico'),
      c('16.png', { size: 16 }),
      c('touch.png', { rel: 'apple-touch-icon', size: 180 }),
      c('logo.svg', { type: 'image/svg+xml' }),
    ]);
    expect(urls(ranked)).toEqual([
      'https://example.edu/logo.svg',
      'https://example.edu/touch.png',
      'https://example.edu/16.png',
      'https://example.edu/favicon.ico',
    ]);
  });

  it('I-icon-29: the largest raster of 32 to 512 px first, an unsized one counting as 48, then bigger and smaller ones', () => {
    const ranked = rankIcons([
      c('16.png', { size: 16 }),
      c('1024.png', { size: 1024 }),
      c('unknown.png'),
      c('192.png', { size: 192 }),
      c('32.png', { size: 32 }),
      c('512.png', { size: 512 }),
    ]);
    expect(urls(ranked)).toEqual(
      ['512.png', '192.png', 'unknown.png', '32.png', '1024.png', '16.png'].map((f) => `https://example.edu/${f}`),
    );
  });

  it('I-icon-30: "any" and a .svg address count as scalable; duplicates go; ties keep the page’s order', () => {
    const ranked = rankIcons([
      c('a.png', { size: 64 }),
      c('b.png', { size: 64 }),
      c('a.png', { size: 64 }),
      c('vector.svg'),
    ]);
    expect(urls(ranked)).toEqual(['vector.svg', 'a.png', 'b.png'].map((f) => `https://example.edu/${f}`));
  });
});

describe('what a downloaded file is', () => {
  it('I-icon-31: the first bytes decide the kind', () => {
    expect(sniffIcon(png())).toBe('image/png');
    expect(sniffIcon(jpeg())).toBe('image/jpeg');
    expect(sniffIcon(webp())).toBe('image/webp');
    expect(sniffIcon(enc(SVG_OK))).toBe('image/svg+xml');
    expect(sniffIcon(enc(SVG_INKSCAPE))).toBe('image/svg+xml');
    expect(sniffIcon(ico([{ size: 16, data: png() }]))).toBe('ico');
    expect(sniffIcon(enc('<html><body>not found</body></html>'))).toBeNull();
    expect(sniffIcon(enc('GIF89a....'))).toBeNull();
    expect(sniffIcon(new Uint8Array(0))).toBeNull();
  });

  it('I-icon-32: an ICO gives its largest PNG, and nothing when it holds only bitmaps', () => {
    const big = png(300, 9);
    const file = ico([
      { size: 16, data: png(100, 5) },
      { size: 48, data: big },
      { size: 256, data: bitmap() },
    ]);
    expect(Array.from(icoLargestPng(file) ?? [])).toEqual(Array.from(big));
    expect(icoLargestPng(ico([{ size: 16, data: bitmap() }]))).toBeNull();
    expect(icoLargestPng(new Uint8Array([0, 0, 1, 0, 9, 0]))).toBeNull();
    // An entry that points outside the file is skipped, not read.
    const bad = ico([{ size: 16, data: png() }]);
    new DataView(bad.buffer).setUint32(6 + 12, 99_999, true);
    expect(icoLargestPng(bad)).toBeNull();
  });
});

describe('what is kept', () => {
  it('I-icon-33: a PNG, JPEG, WebP or clean SVG with a matching type is kept as it is', () => {
    for (const [bytes, type, mime] of [
      [png(), 'image/png', 'image/png'],
      [png(), 'image/png; charset=binary', 'image/png'],
      [jpeg(), 'IMAGE/JPEG', 'image/jpeg'],
      [webp(), 'image/webp', 'image/webp'],
      [enc(SVG_OK), 'image/svg+xml', 'image/svg+xml'],
      [enc(SVG_INKSCAPE), 'image/svg+xml; charset=utf-8', 'image/svg+xml'],
    ] as const) {
      const verdict = checkIcon(bytes, type);
      expect(verdict, type).toMatchObject({ ok: true, mime });
    }
  });

  it('I-icon-112: an ICO of bitmaps becomes a PNG of its largest one, with the AND mask as transparency', () => {
    // A 2×2 bitmap of 24 bits, rows bottom-up: red, green on the top row; blue, white below; the top-left transparent.
    const header = new Uint8Array(40);
    const v = new DataView(header.buffer);
    v.setUint32(0, 40, true);
    v.setInt32(4, 2, true);
    v.setInt32(8, 4, true); // twice the height: the mask is counted
    v.setUint16(12, 1, true);
    v.setUint16(14, 24, true);
    // Rows padded to 4 bytes, BGR. Bottom row first: blue, white.
    const pixels = new Uint8Array([255, 0, 0, 255, 255, 255, 0, 0, 0, 0, 255, 0, 255, 0, 0, 0]);
    // Mask rows padded to 4 bytes, bottom row first: none transparent; the top row's first pixel transparent.
    const mask = new Uint8Array([0, 0, 0, 0, 0x80, 0, 0, 0]);
    const entry = new Uint8Array([...header, ...pixels, ...mask]);
    const verdict = checkIcon(ico([{ size: 2, data: entry }]), 'image/x-icon');
    expect(verdict).toMatchObject({ ok: true, mime: 'image/png' });
    const bytes = verdict.ok ? verdict.bytes : new Uint8Array();
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([2, 2]);
    // The pixels, read back through zlib: each row a filter byte, then RGBA.
    const idat = bytes.subarray(41, 41 + view.getUint32(33));
    const raw = inflateSync(idat);
    expect([...raw]).toEqual([0, 255, 0, 0, 0, 0, 255, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255]);
  });

  it('I-icon-34: an icon served as image/x-icon may hold a PNG, an ICO becomes its largest PNG', () => {
    expect(checkIcon(png(), 'image/x-icon')).toMatchObject({ ok: true, mime: 'image/png' });
    expect(checkIcon(png(), 'image/vnd.microsoft.icon')).toMatchObject({ ok: true, mime: 'image/png' });
    const file = ico([
      { size: 16, data: png(100) },
      { size: 32, data: png(200) },
    ]);
    const verdict = checkIcon(file, 'image/x-icon');
    expect(verdict).toMatchObject({ ok: true, mime: 'image/png' });
    expect(verdict.ok && verdict.bytes.length).toBe(200);
    expect(checkIcon(ico([{ size: 16, data: bitmap() }]), 'image/x-icon')).toEqual({
      ok: false,
      reason: 'ICO with no picture we can read',
    });
    expect(checkIcon(file, 'image/png')).toMatchObject({ ok: false });
  });

  it('I-icon-35: the Content-Type must agree with the bytes: a PNG sent as HTML, text or nothing is refused', () => {
    for (const type of [
      'text/html',
      'text/plain',
      'application/octet-stream',
      '',
      null,
      undefined,
      'image/jpeg',
      'image/svg+xml',
    ]) {
      expect(checkIcon(png(), type), String(type)).toEqual({
        ok: false,
        reason: 'content type does not match the file',
      });
    }
    // An SVG must say so: it is text, and under an icon type it would be served as an image of another kind.
    expect(checkIcon(enc(SVG_OK), 'image/x-icon')).toMatchObject({ ok: false });
    expect(checkIcon(enc(SVG_OK), 'text/xml')).toMatchObject({ ok: false });
  });

  it('I-icon-36: not a picture, empty or too large is refused', () => {
    expect(checkIcon(enc('<html>404</html>'), 'image/png')).toEqual({ ok: false, reason: 'not a picture we serve' });
    expect(checkIcon(new Uint8Array(0), 'image/png')).toEqual({ ok: false, reason: 'empty' });
    expect(checkIcon(png(ICON_MAX_BYTES), 'image/png')).toMatchObject({ ok: true });
    expect(checkIcon(png(ICON_MAX_BYTES + 1), 'image/png')).toEqual({ ok: false, reason: 'too large' });
  });
});

describe('the SVG check', () => {
  const svg = (inner: string, attrs = '') => `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${inner}</svg>`;

  it('I-icon-37: shapes, gradients by #id and the usual editor furniture pass', () => {
    expect(svgProblem(SVG_OK)).toBeNull();
    expect(svgProblem(SVG_INKSCAPE)).toBeNull();
    expect(svgProblem(svg('<image href="data:image/png;base64,iVBORw0KGgo="/>'))).toBeNull();
    expect(svgProblem(svg('<style>.a{fill:url(#g)} .b{fill:red}</style><rect class="a"/>'))).toBeNull();
    expect(svgProblem(svg('<text>onion = 5 and the url is fine</text>'))).toBeNull();
  });

  it('I-icon-38: a script in any form is refused', () => {
    for (const bad of [
      svg('<script>alert(1)</script>'),
      svg('<SCRIPT src="x.js"></SCRIPT>'),
      svg('<rect onload="alert(1)"/>'),
      svg('<rect onclick = "x()"/>'),
      svg('<rect', 'onmouseover="x()"').concat('/>'),
      svg('<a href="javascript:alert(1)"><rect/></a>'),
      svg('<a xlink:href="JavaScript:alert(1)"><rect/></a>'),
      svg('<animate attributeName="href" values="javascript:alert(1)"/>'),
      svg('<set attributeName="onmouseover" to="alert(1)"/>'),
    ]) {
      expect(svgProblem(bad), bad).not.toBeNull();
    }
  });

  it('I-icon-39: foreignObject, embedded objects and frames are refused', () => {
    for (const bad of [
      svg('<foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><iframe src="x"/></body></foreignObject>'),
      svg('<ForeignObject/>'),
      svg('<iframe src="https://evil.example"/>'),
      svg('<embed src="x.swf"/>'),
      svg('<object data="x"/>'),
      svg('<video/>'),
    ]) {
      expect(svgProblem(bad), bad).not.toBeNull();
    }
  });

  it('I-icon-40: anything that loads another file or page is refused', () => {
    for (const bad of [
      svg('<image href="https://evil.example/x.png"/>'),
      svg('<image xlink:href="http://evil.example/x.png"/>'),
      svg('<image href="//evil.example/x.png"/>'),
      svg('<image href="/relative.png"/>'),
      svg('<image href="data:image/svg+xml;base64,PHN2Zz4="/>'),
      svg('<image href="data:text/html;base64,PGh0bWw+"/>'),
      svg('<use href="other.svg#a"/>'),
      svg('<a href="https://evil.example"><rect/></a>'),
      svg('<rect style="fill:url(https://evil.example/x)"/>'),
      svg('<rect fill="url(\'http://evil.example/x\')"/>'),
      svg('<style>@import url(https://evil.example/a.css);</style>'),
      svg('<style>@import "a.css";</style>'),
      svg('<rect src="x"/>'),
      `<?xml-stylesheet href="https://evil.example/a.css"?>${SVG_OK}`,
    ]) {
      expect(svgProblem(bad), bad).not.toBeNull();
    }
  });

  it('I-icon-41: XML entities and an internal doctype subset are refused', () => {
    const lol = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;">]><svg xmlns="http://www.w3.org/2000/svg">&b;</svg>`;
    expect(svgProblem(lol)).not.toBeNull();
    expect(svgProblem(`<!DOCTYPE svg [ ]><svg xmlns="http://www.w3.org/2000/svg"/>`)).not.toBeNull();
    expect(svgProblem('<!ENTITY x "y"><svg/>')).not.toBeNull();
  });

  it('I-icon-42: text that is not an SVG is refused, and the check runs on the bytes in checkIcon', () => {
    expect(svgProblem('<html></html>')).toBe('not an SVG');
    expect(checkIcon(enc(svg('<script>1</script>')), 'image/svg+xml')).toEqual({ ok: false, reason: 'unsafe SVG' });
  });
});
