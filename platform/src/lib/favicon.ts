import { decodeIcoBitmap, encodePng } from './ico-bitmap';

/**
 * Finding and vetting a website's icon, as pure functions on what a site answered. Nothing here fetches:
 * `server/favicon-fetch.ts` asks, these decide. The icon is served from our own origin (`app/institutions/[name]/logo`),
 * so every byte is checked before it is kept: its size, its kind (by its content, not only by what the site said) and,
 * for an SVG, that it holds nothing that runs or loads anything.
 */

/** The biggest icon kept, and the most of a page read, in bytes. */
export const ICON_MAX_BYTES = 150_000;

/** The kinds of picture we serve. An ICO is not one: its largest picture, as a PNG, is. */
export const ICON_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'] as const;
export type IconMime = (typeof ICON_MIMES)[number];

/** What `rel` of a `<link>` an icon came from. */
export type IconRel = 'icon' | 'apple-touch-icon';

export interface IconCandidate {
  /** Absolute, https. */
  url: string;
  rel: IconRel;
  /** The largest side the page declares (`sizes="32x32"`), `'any'` for a scalable one, null when it says nothing. */
  size: number | 'any' | null;
  /** The declared `type`, lower case, or null. */
  type: string | null;
}

/** A tag's attributes, names lower case. Tolerant: quotes or none, any order, junk skipped. */
function attributes(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of tag.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = m[1].toLowerCase();
    if (!out.has(name)) out.set(name, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

/** The text of an attribute value with the entities a URL has (`&amp;`) read. */
function unescapeAttribute(v: string): string {
  return v.replace(
    /&(amp|quot|apos|#39|#x27);/gi,
    (_m, e: string) => ({ amp: '&', quot: '"' })[e.toLowerCase()] ?? "'",
  );
}

function declaredSize(sizes: string | undefined): number | 'any' | null {
  if (!sizes) return null;
  let best: number | null = null;
  for (const token of sizes.toLowerCase().split(/\s+/)) {
    if (token === 'any') return 'any';
    const m = /^(\d{1,4})x(\d{1,4})$/.exec(token);
    if (m) best = Math.max(best ?? 0, Number(m[1]), Number(m[2]));
  }
  return best;
}

/**
 * The icons a page declares: its `<link rel="icon">`, `rel="shortcut icon"` and `rel="apple-touch-icon"`, each resolved
 * against `base` (the page's address), https only. Reads the first {@link ICON_MAX_BYTES} of the page, ignores comments, and
 * skips what it cannot make sense of. No `<base>` tag is followed.
 */
export function iconCandidates(html: string, base: string): IconCandidate[] {
  const text = html.slice(0, ICON_MAX_BYTES).replace(/<!--[\s\S]*?-->/g, ' ');
  const out: IconCandidate[] = [];
  for (const m of text.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = attributes(m[1]);
    const rels = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
    const rel: IconRel | null = rels.some((r) => r === 'apple-touch-icon' || r === 'apple-touch-icon-precomposed')
      ? 'apple-touch-icon'
      : rels.includes('icon')
        ? 'icon'
        : null;
    const href = attrs.get('href')?.trim();
    if (!rel || !href) continue;
    let url: URL;
    try {
      url = new URL(unescapeAttribute(href), base);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.username || url.password) continue;
    url.hash = '';
    const size = declaredSize(attrs.get('sizes')) ?? (rel === 'apple-touch-icon' ? 180 : null);
    out.push({ url: url.toString(), rel, size, type: attrs.get('type')?.trim().toLowerCase() || null });
  }
  return out;
}

const isSvg = (c: IconCandidate) => c.type === 'image/svg+xml' || /\.svg$/i.test(new URL(c.url).pathname);
const isIco = (c: IconCandidate) =>
  c.type === 'image/x-icon' || c.type === 'image/vnd.microsoft.icon' || /\.ico$/i.test(new URL(c.url).pathname);

/** A candidate's rank, the best first: SVG, then the largest raster of 32 to 512 px, then larger or unsized, smaller, and ICO last. */
function score(c: IconCandidate): number {
  if (isIco(c)) return 0;
  if (isSvg(c)) return 1000;
  const size = c.size === 'any' ? 180 : (c.size ?? 48);
  if (size >= 32 && size <= 512) return 500 + size / 1000;
  if (size > 512) return 300 - size / 10000;
  return 100 + size / 1000;
}

/**
 * The candidates in the order to try them: an SVG first, then the largest raster up to 512 px and at least 32 px, then the
 * others, an ICO last. Duplicates are dropped. Stable: a page's own order breaks a tie.
 */
export function rankIcons(candidates: readonly IconCandidate[]): IconCandidate[] {
  const seen = new Set<string>();
  return candidates
    .map((c, i) => ({ c, i, s: score(c) }))
    .filter(({ c }) => !seen.has(c.url) && !!seen.add(c.url))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map(({ c }) => c);
}

// -- the bytes ------------------------------------------------------------------------------------------------

/** The kind of picture the first bytes say it is: ours, or `'ico'`, or null. */
export function sniffIcon(bytes: Uint8Array): IconMime | 'ico' | null {
  const at = (i: number, ...v: number[]) => v.every((b, k) => bytes[i + k] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  if (at(0, 0, 0, 1, 0)) return 'ico';
  // SVG is text: a `<svg` element after, at most, a BOM, an XML declaration, comments and a doctype.
  const head = new TextDecoder('utf-8').decode(bytes.subarray(0, 4096)).replace(/^﻿/, '');
  const prolog =
    /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>[]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i;
  return prolog.test(head) ? 'image/svg+xml' : null;
}

/**
 * The largest picture inside an ICO file, as a PNG, or null when it has none we can read: a PNG entry as it is, a bitmap
 * entry decoded (`lib/ico-bitmap.ts`; most universities' `/favicon.ico` holds only bitmaps). Of two the same size, a PNG
 * or the deeper bitmap; a bitmap whose PNG would be over {@link ICON_MAX_BYTES} gives way to the next.
 */
export function icoLargestPng(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 22 || bytes[0] !== 0 || bytes[1] !== 0 || bytes[2] !== 1 || bytes[3] !== 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(4, true);
  if (count < 1 || count > 64 || 6 + count * 16 > bytes.length) return null;
  const entries: { size: number; depth: number; data: Uint8Array }[] = [];
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16;
    const width = bytes[entry] || 256;
    const height = bytes[entry + 1] || 256;
    const length = view.getUint32(entry + 8, true);
    const offset = view.getUint32(entry + 12, true);
    if (length < 8 || offset > bytes.length || length > bytes.length - offset) continue;
    const data = bytes.subarray(offset, offset + length);
    const png = sniffIcon(data) === 'image/png';
    entries.push({ size: Math.max(width, height), depth: png ? 64 : view.getUint16(entry + 6, true), data });
  }
  entries.sort((a, b) => b.size - a.size || b.depth - a.depth);
  for (const { data } of entries) {
    if (sniffIcon(data) === 'image/png') return data.slice();
    const bitmap = decodeIcoBitmap(data);
    // Written uncompressed: a large bitmap can be over the limit, and a smaller entry is the next best.
    const png = bitmap && encodePng(bitmap);
    if (png && png.length <= ICON_MAX_BYTES) return png;
  }
  return null;
}

/** The only addresses an SVG may point at: a part of itself, or a small picture inside it. */
const INLINE_HREF = /^(#|data:image\/(png|jpeg|webp|gif);base64,)/i;

/**
 * Why an SVG is not safe to serve, or null if it is. Refused, not cleaned: a script (`<script>`, an `on…=` handler, a
 * `javascript:` address), `<foreignObject>` (HTML inside), anything that loads another file or page (an `href` that is
 * not `#id` or an inline PNG/JPEG/WebP/GIF, `url(` to another place, `@import`, `src=`, `<?xml-stylesheet`), embedded
 * objects, animation that can set an `href`, and an XML entity or an internal doctype subset. An SVG of shapes, text,
 * paths and gradients with `#id` references passes. It is also served under a policy that allows nothing.
 */
export function svgProblem(svg: string): string | null {
  const s = svg.replace(/^﻿/, '');
  if (!/<svg[\s>]/i.test(s)) return 'not an SVG';
  if (/<!ENTITY/i.test(s) || /<!DOCTYPE[^>]*\[/i.test(s)) return 'entity or doctype subset';
  if (/<\?xml-stylesheet/i.test(s)) return 'external stylesheet';
  if (/<\s*(script|foreignObject|iframe|embed|object|audio|video|canvas|animate|set|handler|listener)\b/i.test(s)) {
    return 'script or embedded content';
  }
  if (/(^|[\s"'/;])on[a-z]+\s*=/i.test(s)) return 'event handler';
  if (/(java|vb)script\s*:/i.test(s)) return 'script address';
  for (const m of s.matchAll(/\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    if (!INLINE_HREF.test((m[1] ?? m[2] ?? '').trim())) return 'external reference';
  }
  if (/\bsrc\s*=/i.test(s) || /@import/i.test(s)) return 'external reference';
  for (const m of s.matchAll(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi)) {
    if (!INLINE_HREF.test(m[2].trim())) return 'external reference';
  }
  return null;
}

export type IconVerdict = { ok: true; mime: IconMime; bytes: Uint8Array } | { ok: false; reason: string };

/** The kind a `Content-Type` header names, without its parameters, lower case; null for none. */
function declaredKind(contentType: string | null | undefined): string | null {
  return contentType ? contentType.split(';')[0].trim().toLowerCase() || null : null;
}

/**
 * Whether downloaded bytes may be kept, and what to keep: at most {@link ICON_MAX_BYTES}; of a kind we serve, which the bytes
 * themselves show; and the site's `Content-Type` must name the same kind (a PNG sent as `text/html` is refused, an
 * `image/x-icon` holding a PNG is accepted as the PNG it is). An ICO becomes its largest picture, as a PNG. An SVG must pass
 * {@link svgProblem}.
 */
export function checkIcon(bytes: Uint8Array, contentType: string | null | undefined): IconVerdict {
  if (bytes.byteLength === 0) return { ok: false, reason: 'empty' };
  if (bytes.byteLength > ICON_MAX_BYTES) return { ok: false, reason: 'too large' };
  const kind = sniffIcon(bytes);
  if (kind === null) return { ok: false, reason: 'not a picture we serve' };
  const declared = declaredKind(contentType);
  const iconType = declared !== null && ['image/x-icon', 'image/vnd.microsoft.icon', 'image/ico'].includes(declared);
  // An icon is often sent as `image/x-icon` whatever it holds: a PNG, JPEG or WebP under an icon type is fine, an SVG
  // is not (it is text, and must say so). A missing type or `text/html` is never fine.
  const agrees = declared === kind || (iconType && kind !== 'image/svg+xml');
  if (!agrees) return { ok: false, reason: 'content type does not match the file' };
  if (kind === 'ico') {
    const png = icoLargestPng(bytes);
    return png && png.length <= ICON_MAX_BYTES
      ? { ok: true, mime: 'image/png', bytes: png }
      : { ok: false, reason: 'ICO with no picture we can read' };
  }
  if (kind === 'image/svg+xml' && svgProblem(new TextDecoder('utf-8').decode(bytes)) !== null) {
    return { ok: false, reason: 'unsafe SVG' };
  }
  return { ok: true, mime: kind, bytes };
}
