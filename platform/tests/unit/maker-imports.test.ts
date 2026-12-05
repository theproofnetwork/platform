import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Issue #408: nothing but the LMSR's own files may depend on the LMSR. A page or a server module that imported its maths
 * would work today and be wrong for the second maker, so the way in is only the interface: the engine asks
 * `getMaker(type)` (`server/makers/`), a page asks `makerUi(type)` (`lib/maker-ui.ts`). This reads every import in
 * `src` and fails when a file outside the LMSR's reaches for it, naming the file, so that the rule is checked and not
 * remembered.
 */

const SRC = path.join(__dirname, '..', '..', 'src');
const rel = (file: string) => path.relative(SRC, file).split(path.sep).join('/');

/** Every `.ts` and `.tsx` file under `dir`. */
function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** The module specifiers a file imports or re-exports (static, dynamic and side-effect imports). */
function specifiers(source: string): string[] {
  const found: string[] = [];
  for (const re of [
    /\b(?:import|export)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
  ])
    for (const m of source.matchAll(re)) found.push(m[1]);
  return found;
}

/** The file in `src` a specifier from `from` names, as a path relative to `src`; `null` for a package. */
function resolve(from: string, specifier: string): string | null {
  const base = specifier.startsWith('@/')
    ? path.join(SRC, specifier.slice(2))
    : specifier.startsWith('.')
      ? path.resolve(path.dirname(from), specifier)
      : null;
  if (!base) return null;
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')])
    if (fs.existsSync(candidate)) return rel(candidate);
  return null;
}

const FILES = sources(SRC);
const IMPORTS = FILES.flatMap((file) =>
  specifiers(fs.readFileSync(file, 'utf8')).flatMap((s) => {
    const to = resolve(file, s);
    return to ? [{ from: rel(file), to }] : [];
  }),
);

/** Who imports `target`, from what is in `src`. */
const importersOf = (target: string) => IMPORTS.filter((i) => i.to === target).map((i) => i.from);

describe('F-408-imports: only the LMSR’s own files import the LMSR', () => {
  it('the scan sees the imports it is meant to see', () => {
    expect(FILES.length).toBeGreaterThan(200);
    expect(importersOf('server/makers/lmsr.ts')).toEqual(['server/makers/index.ts']);
    expect(importersOf('lib/money.ts').length).toBeGreaterThan(5);
  });

  it('the LMSR’s maths (lib/lmsr.ts) is imported by its maker and its descriptor, and nothing else', () => {
    expect(importersOf('lib/lmsr.ts').sort()).toEqual(['lib/lmsr-ui.ts', 'server/makers/lmsr.ts']);
  });

  it('its closed forms for the pages (lib/lmsr-curve.ts) are imported by its descriptor alone', () => {
    expect(importersOf('lib/lmsr-curve.ts')).toEqual(['lib/lmsr-ui.ts']);
  });

  it('its descriptor (lib/lmsr-ui.ts) is imported by its maker and the registry of descriptors alone', () => {
    expect(importersOf('lib/lmsr-ui.ts').sort()).toEqual(['lib/maker-ui.ts', 'server/makers/lmsr.ts']);
  });

  it('its maker (server/makers/lmsr.ts) is imported by the registry of makers alone', () => {
    expect(importersOf('server/makers/lmsr.ts')).toEqual(['server/makers/index.ts']);
  });

  it('no file names the type as a string except the registry, its own files and the column’s default', () => {
    const named = FILES.filter((file) => /['"]lmsr['"]/.test(fs.readFileSync(file, 'utf8'))).map(rel);
    // The API's example is the book since it is the default (#219).
    expect(named.sort()).toEqual(['db/schema.ts', 'lib/maker-ui.ts', 'server/makers/lmsr.ts']);
  });

  it('the maths a page computes from a market is behind the descriptor: pages and the forecast name no maker', () => {
    // The generic modules import the interface (`price-curve`, `maker-ui`), never a maker's maths.
    for (const generic of [
      'lib/forecast.ts',
      'lib/staging.ts',
      'lib/market-depth.ts',
      'lib/carry-stake.ts',
      'lib/cards.ts',
    ]) {
      const reached = IMPORTS.filter((i) => i.from === generic).map((i) => i.to);
      for (const to of reached) expect(to, `${generic} imports ${to}`).not.toMatch(/(^|\/)lmsr/);
    }
  });
});
