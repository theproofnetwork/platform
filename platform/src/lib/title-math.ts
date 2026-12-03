/**
 * Maths in a problem's title (#265): `$…$` only, inline, no Markdown. A pair counts as maths when the opening `$` is
 * followed by a non-space and the closing one follows a non-space and isn't followed by a digit (Pandoc's rule), so a
 * price ("$5 or $6") stays text. Whatever isn't a pair is text, dollars included.
 */
export type TitlePart = { text: string } | { tex: string };

const MATH = /\$(?=\S)([^$\n]*?\S)\$(?!\d)/g;

export function titleParts(title: string): TitlePart[] {
  const parts: TitlePart[] = [];
  let at = 0;
  for (const m of title.matchAll(MATH)) {
    if (m.index > at) parts.push({ text: title.slice(at, m.index) });
    parts.push({ tex: m[1] });
    at = m.index + m[0].length;
  }
  if (at < title.length) parts.push({ text: title.slice(at) });
  return parts;
}

export function hasTitleMath(title: string): boolean {
  return titleParts(title).some((p) => 'tex' in p);
}

const GREEK: Record<string, string> = {
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  pi: 'π',
  rho: 'ρ',
  sigma: 'σ',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'φ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Sigma: 'Σ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
};
const SYMBOLS: Record<string, string> = {
  le: '≤',
  leq: '≤',
  ge: '≥',
  geq: '≥',
  ne: '≠',
  neq: '≠',
  equiv: '≡',
  approx: '≈',
  sim: '∼',
  cdot: '·',
  times: '×',
  to: '→',
  infty: '∞',
  in: '∈',
  notin: '∉',
  subset: '⊂',
  subseteq: '⊆',
  cup: '∪',
  cap: '∩',
  forall: '∀',
  exists: '∃',
  neg: '¬',
  land: '∧',
  lor: '∨',
  mid: '∣',
  ldots: '…',
  dots: '…',
  cdots: '⋯',
  pm: '±',
  sqrt: '√',
  partial: '∂',
  nabla: '∇',
  sum: '∑',
  prod: '∏',
  int: '∫',
  circ: '∘',
  emptyset: '∅',
  ell: 'ℓ',
  aleph: 'ℵ',
};
const BLACKBOARD: Record<string, string> = { N: 'ℕ', Z: 'ℤ', Q: 'ℚ', R: 'ℝ', C: 'ℂ', P: 'ℙ', F: '𝔽' };

/** A table's own entry only: a title's `\constructor` must not reach `Object.prototype`. */
const own = (table: Record<string, string>, key: string): string | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;

/** One formula as readable text: Greek letters and common symbols as characters, the rest as written. */
function plainTex(tex: string): string {
  return tex
    .replace(/\\mathbb\s*\{?\s*([A-Z])\s*\}?/g, (m, l: string) => own(BLACKBOARD, l) ?? m)
    .replace(/\\(?:operatorname|mathrm|text|mathit|mathbf|mathcal)\s*\{([^{}]*)\}/g, '$1')
    .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '$1/$2')
    .replace(/\\frac\s+(\S)\s+(\S)/g, '$1/$2')
    .replace(/\\pmod\s*\{([^{}]*)\}/g, ' (mod $1)')
    .replace(/\\([A-Za-z]+)/g, (m, name: string) => own(GREEK, name) ?? own(SYMBOLS, name) ?? m)
    .replace(/\\[,;:! ]/g, ' ')
    .replace(/\\([{}])/g, '$1')
    .replace(/([_^])\{([^{}]*)\}/g, (_, op: string, inner: string) =>
      inner.length === 1 ? `${op}${inner}` : `${op}(${inner})`,
    )
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * A title as plain text, where no maths can be drawn (#265): the page's `<title>`, share previews, preview images, mail
 * subjects. `$e^u$` becomes `e^u`, `$\mathbb{Q}$` `ℚ`, `$\kappa$` `κ`; a title without maths is returned as it is.
 */
export function plainTitle(title: string): string {
  const parts = titleParts(title);
  if (!parts.some((p) => 'tex' in p)) return title;
  return parts.map((p) => ('tex' in p ? plainTex(p.tex) : p.text)).join('');
}
