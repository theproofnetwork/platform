import { FORMATS, type Fields } from './contract/parameters';
import { cleanVersion } from './verifier-versions';

/**
 * A challenge from one Lean file (#137): a shortcut for creators without a repository. The platform writes the
 * package around the file (`lakefile.toml`, `lake-manifest.json`, `lean-toolchain`) and stores it as an ordinary
 * challenge snapshot (`server/snapshots/single-file.ts`), so the verifier and everything after it see a repository,
 * as for any other challenge. Pure and client-safe: the create form checks the file with the same rules before it is
 * sent, and the API checks it again.
 *
 * The one place outside a verifier's images that knows how a Lean package is laid out (invariant 7's exception,
 * `ARCHITECTURE.md`, "A challenge from one Lean file"). It is only offered for a verifier whose challenges are a
 * repository with a `lean_module` and a `lean_name` field and that declares its Lean version (`versions.lean`).
 */

/** The largest file taken, in bytes of UTF-8. A statement and its definitions fit in far less. */
export const MAX_FILE_BYTES = 256 * 1024;
/** At most this much of a generated bundle, and of its browsable copy: the file and its package, with room. */
export const MAX_GENERATED_BYTES = 1_000_000;

/** One entry of a `lake-manifest.json`, as Lake writes it. */
interface ManifestPackage {
  url: string;
  type: 'git';
  subDir: null;
  scope: string;
  rev: string;
  name: string;
  manifestFile: string;
  inputRev: string;
  inherited: boolean;
  configFile: string;
}

/** A Mathlib commit a single file can be built on, with what its own manifest pins. */
export interface MathlibOption {
  commit: string;
  label: string;
  /** Mathlib's `configFile` at the commit. */
  configFile: string;
  /** Its manifest's packages, which a package that requires it inherits. */
  packages: Omit<ManifestPackage, 'inherited'>[];
  /** The module roots a file may import with it, besides Lean's own. */
  roots: string[];
}

const community = (name: string, repo: string, rev: string, inputRev: string, configFile = 'lakefile.toml') => ({
  url: `https://github.com/leanprover-community/${repo}`,
  type: 'git' as const,
  subDir: null,
  scope: 'leanprover-community',
  rev,
  name,
  manifestFile: 'lake-manifest.json',
  inputRev,
  configFile,
});

/**
 * The Mathlib commits offered, by the Lean version a verifier declares (#14): only those whose packages are compiled
 * into the verifier's archives already, so a challenge on one doesn't pay for a Mathlib build. The platform can't
 * read that off the archives, so the list is kept here, by hand, from the Lean verifier's own notes
 * (`theproofnetwork/lean-verifier`, `notes/lake-overhead.md`: Mathlib `85e3a25e` for `v4.34.0-rc2`). A Lean version
 * that isn't here gets "no Mathlib" only. Packages copied from Mathlib's `lake-manifest.json` at the commit.
 */
export const MATHLIB: Record<string, MathlibOption[]> = {
  'v4.34.0-rc2': [
    {
      commit: '85e3a25e006c35636f0e53b0e9296caca2685bc0',
      label: 'Mathlib 85e3a25 (2026, for Lean v4.34.0-rc2)',
      configFile: 'lakefile.lean',
      packages: [
        community('plausible', 'plausible', 'd9598f07b1bc701f1e3aae163d2681c1fd978793', 'main'),
        community('LeanSearchClient', 'LeanSearchClient', 'ba67e212be1197b84c1f1f6299488a10a3002713', 'main'),
        community('importGraph', 'import-graph', 'd8823026ac7ef130c253089d95685f9877b95323', 'main'),
        community('proofwidgets', 'ProofWidgets4', 'a8acbfd87375ff4abe14ce09db5b7664d383bc7f', 'main', 'lakefile.lean'),
        community('aesop', 'aesop', '18889deb9e83ea7420ef51c160d6f88552e744e3', 'master'),
        community('Qq', 'quote4', '507746ab8f4b643ccdacb2ec4cdb5853fa9f8ab3', 'master'),
        community('batteries', 'batteries', 'd54dddc581e08be364c278052863524bff7a99a9', 'main'),
        {
          url: 'https://github.com/leanprover/lean4-cli',
          type: 'git',
          subDir: null,
          scope: 'leanprover',
          rev: 'ab3a82db9fea14cf0fd7f5a2de650f4b534640af',
          name: 'Cli',
          manifestFile: 'lake-manifest.json',
          inputRev: 'v4.34.0-rc2',
          configFile: 'lakefile.toml',
        },
      ],
      roots: ['Mathlib', 'Batteries', 'Aesop', 'Qq', 'ProofWidgets', 'Plausible', 'ImportGraph', 'LeanSearchClient'],
    },
  ],
};

const MATHLIB_URL = 'https://github.com/leanprover-community/mathlib4';
/** Lean's own module roots: always there, whatever the package requires. */
const LEAN_ROOTS = ['Init', 'Std', 'Lean', 'Lake'];
/** The generated package's name; its dependencies have other names. */
export const PACKAGE_NAME = 'challenge';
/** The module, unless the creator names another. */
export const DEFAULT_MODULE = 'Challenge';

/** What a verifier offers for single files: its Lean version and the Mathlib commits. Null: none. */
export interface SingleFileOptions {
  lean: string;
  mathlib: { commit: string; label: string }[];
}

/**
 * Whether a verifier's challenges can be made from one file: they are a repository with a Lean module and theorem
 * among their fields, and the verifier says which Lean it checks with (written into `lean-toolchain`).
 */
export function singleFileOptions(verifier: {
  source: 'required' | 'none';
  fields: Fields;
  versions: Record<string, unknown>;
}): SingleFileOptions | null {
  const formats = Object.values(verifier.fields).map((f) => (f.type === 'string' ? f.format : null));
  if (verifier.source !== 'required' || !formats.includes('lean_module') || !formats.includes('lean_name')) return null;
  const lean = cleanVersion(verifier.versions.lean);
  if (!lean) return null;
  return { lean, mathlib: (MATHLIB[lean] ?? []).map(({ commit, label }) => ({ commit, label })) };
}

/** Why a file can't be a challenge: an API error code and a message for the creator. */
export interface FileProblem {
  code: 'file_too_large' | 'file_not_utf8' | 'file_not_one_module' | 'invalid_file';
  message: string;
}

const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`;

/**
 * The file's text, or why it can't be one: at most `MAX_FILE_BYTES` of UTF-8, without NUL. Bytes (an upload) are
 * decoded strictly; a string (from JSON) must be well-formed Unicode, which a lone surrogate isn't.
 */
export function readLeanFile(input: string | Uint8Array): { text: string } | { problem: FileProblem } {
  let text: string;
  let bytes: number;
  if (typeof input === 'string') {
    if (!input.isWellFormed()) {
      return {
        problem: { code: 'file_not_utf8', message: 'The file isn’t valid UTF-8 text (it has a lone surrogate).' },
      };
    }
    text = input;
    bytes = new TextEncoder().encode(input).length;
  } else {
    bytes = input.length;
    if (bytes > MAX_FILE_BYTES) return { problem: tooLarge(bytes) };
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
      return {
        problem: { code: 'file_not_utf8', message: 'The file isn’t UTF-8 text. Save it as UTF-8 and try again.' },
      };
    }
  }
  if (bytes > MAX_FILE_BYTES) return { problem: tooLarge(bytes) };
  if (text.trim() === '') return { problem: { code: 'invalid_file', message: 'The file is empty.' } };
  if (text.includes('\0')) {
    return {
      problem: { code: 'invalid_file', message: 'The file contains a NUL character, so it isn’t Lean source.' },
    };
  }
  return { text };
}

function tooLarge(bytes: number): FileProblem {
  return {
    code: 'file_too_large',
    message: `The file is ${kb(bytes)}; a single-file challenge is at most ${kb(MAX_FILE_BYTES)}. Use a repository for a larger one.`,
  };
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/**
 * The modules a file imports, read from its header as Lean does: comments and whitespace, an optional `module` and
 * `prelude`, then `import` commands (`public`, `meta` and `all` allowed). The header ends at the first other token,
 * or at a doc comment. Names must be plain dotted ASCII identifiers.
 */
export function leanImports(text: string): { imports: string[] } | { problem: string } {
  const imports: string[] = [];
  let at = 0;
  const skip = (): string | null => {
    for (;;) {
      while (at < text.length && /\s/.test(text[at])) at += 1;
      if (text.startsWith('--', at)) {
        const end = text.indexOf('\n', at);
        at = end < 0 ? text.length : end + 1;
      } else if (text.startsWith('/-', at) && !text.startsWith('/--', at) && !text.startsWith('/-!', at)) {
        // Block comments nest.
        let depth = 0;
        do {
          if (text.startsWith('/-', at)) {
            depth += 1;
            at += 2;
          } else if (text.startsWith('-/', at)) {
            depth -= 1;
            at += 2;
          } else if (at >= text.length) {
            return 'a comment in the header is never closed';
          } else {
            at += 1;
          }
        } while (depth > 0);
      } else {
        return null;
      }
    }
  };
  const word = (): string => {
    const m = /^[^\s]+/.exec(text.slice(at, at + 400));
    return m ? m[0] : '';
  };
  let first = true;
  for (;;) {
    const unclosed = skip();
    if (unclosed) return { problem: unclosed };
    let w = word();
    if (first && (w === 'module' || w === 'prelude')) {
      at += w.length;
      if (w === 'module') {
        const again = skip();
        if (again) return { problem: again };
        if (word() === 'prelude') at += 'prelude'.length;
      }
      first = false;
      continue;
    }
    first = false;
    let start = at;
    for (const modifier of ['public', 'private', 'meta']) {
      if (w === modifier) {
        at += w.length;
        const again = skip();
        if (again) return { problem: again };
        w = word();
      }
    }
    if (w !== 'import') {
      // Not an import: the header ended before the modifiers.
      at = start;
      break;
    }
    at += w.length;
    const again = skip();
    if (again) return { problem: again };
    if (word() === 'all') {
      at += 3;
      const more = skip();
      if (more) return { problem: more };
    }
    start = at;
    const name = word();
    if (!IDENT.test(name)) {
      return { problem: `the import ${JSON.stringify(name.slice(0, 80))} isn’t a plain module name` };
    }
    at = start + name.length;
    imports.push(name);
  }
  return { imports };
}

/**
 * Whether a module name may be the file's: a dotted identifier that is none of the dependencies' or Lean's, and not
 * `lakefile` (whose file Lake would take for the package's configuration).
 */
export function moduleProblem(name: string, mathlib: MathlibOption | null): string | null {
  if (!FORMATS.lean_module.test(name) || name.length > 200) return 'the module name must be a dotted identifier';
  const root = name.split('.')[0];
  const taken = [...LEAN_ROOTS, ...(mathlib?.roots ?? [])];
  if (taken.some((r) => r.toLowerCase() === root.toLowerCase())) {
    return `the module can’t be named ${root}…: that is ${LEAN_ROOTS.includes(root) ? 'Lean’s' : 'a dependency’s'}`;
  }
  if (name.toLowerCase() === 'lakefile') return 'the module can’t be named lakefile';
  return null;
}

/** The Mathlib option for a commit, under a verifier's Lean; undefined when it isn't offered. */
export function mathlibOption(lean: string, commit: string): MathlibOption | undefined {
  return (MATHLIB[lean] ?? []).find((m) => m.commit === commit);
}

/**
 * A file's imports checked against what the package will have: Lean's own modules, and with Mathlib, Mathlib's and
 * its dependencies'. Anything else would be another module of the challenge, which one file can't bring.
 */
export function importsProblem(text: string, mathlib: MathlibOption | null): FileProblem | null {
  const read = leanImports(text);
  if ('problem' in read) return { code: 'invalid_file', message: `The file’s header can’t be read: ${read.problem}.` };
  const roots = [...LEAN_ROOTS, ...(mathlib?.roots ?? [])];
  const other = read.imports.find((m) => !roots.includes(m.split('.')[0]));
  if (!other) return null;
  const mathlibToo = !mathlib && read.imports.some((m) => m.split('.')[0] === 'Mathlib');
  return {
    code: 'file_not_one_module',
    message: mathlibToo
      ? `The file imports ${other}: choose a Mathlib version, or remove the import.`
      : `The file imports ${other}, which is neither Lean’s own nor in ${mathlib ? 'Mathlib and its dependencies' : 'Lean'}. A single-file challenge is one module; for several, use a repository.`,
  };
}

/** Theorems the file declares, by full name as far as its `namespace`s say: suggestions for the theorem field. */
export function theoremsIn(text: string): string[] {
  const names: string[] = [];
  const scopes: string[][] = [];
  const stripped = text.replace(/\/-[\s\S]*?-\//g, '').replace(/--.*$/gm, '');
  for (const line of stripped.split('\n')) {
    const ns = /^\s*namespace\s+([A-Za-z_][A-Za-z0-9_.']*)\s*$/.exec(line);
    if (ns) {
      scopes.push(ns[1].split('.'));
      continue;
    }
    if (/^\s*(?:noncomputable\s+)?section\b/.test(line)) {
      scopes.push([]);
      continue;
    }
    if (/^\s*end\b/.test(line)) {
      scopes.pop();
      continue;
    }
    const thm =
      /^\s*(?:@\[[^\]]*\]\s*)?(?:(?:private|protected|nonrec)\s+)*(?:theorem|lemma)\s+([A-Za-z_][A-Za-z0-9_.'!?]*)/.exec(
        line,
      );
    if (thm) {
      const full = thm[1].startsWith('_root_.') ? thm[1].slice('_root_.'.length) : [...scopes.flat(), thm[1]].join('.');
      if (FORMATS.lean_name.test(full) && !names.includes(full)) names.push(full);
    }
  }
  return names;
}

/**
 * The package around the file, path to text: what the verifier reads from any challenge repository. The module's
 * file is where Lake looks for it; the library's only root is that module.
 */
export function packageFiles(input: {
  module: string;
  text: string;
  lean: string;
  mathlib: MathlibOption | null;
}): Record<string, string> {
  const { module, text, lean, mathlib } = input;
  const lib = module.split('.')[0];
  const require = mathlib ? `\n[[require]]\nname = "mathlib"\ngit = "${MATHLIB_URL}"\nrev = "${mathlib.commit}"\n` : '';
  const lakefile =
    `name = "${PACKAGE_NAME}"\ndefaultTargets = ["${lib}"]\n${require}\n` +
    `[[lean_lib]]\nname = "${lib}"\nroots = ["${module}"]\n`;
  const packages: ManifestPackage[] = mathlib
    ? [
        {
          url: MATHLIB_URL,
          type: 'git',
          subDir: null,
          scope: '',
          rev: mathlib.commit,
          name: 'mathlib',
          manifestFile: 'lake-manifest.json',
          inputRev: mathlib.commit,
          inherited: false,
          configFile: mathlib.configFile,
        },
        ...mathlib.packages.map((p) => ({ ...p, inherited: true })),
      ]
    : [];
  const manifest = {
    version: '1.2.0',
    packagesDir: '.lake/packages',
    packages,
    name: PACKAGE_NAME,
    lakeDir: '.lake',
  };
  return {
    'lakefile.toml': lakefile,
    'lake-manifest.json': `${JSON.stringify(manifest, null, 1)}\n`,
    'lean-toolchain': `leanprover/lean4:${lean}\n`,
    [`${module.split('.').join('/')}.lean`]: text,
  };
}
