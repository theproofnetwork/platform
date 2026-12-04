/**
 * Prize money others offer for open problems (like lefttosolve.com/prizes): the Clay Millennium Prizes, Erdős's
 * prizes, and a few more. The platform neither offers nor pays any of it; the problem page only says it exists
 * (`app/problems/[slug]/Prize.tsx`).
 *
 * A prize is matched to a challenge by its Lean theorem's name, and only for a statement in a repository of the
 * `theproofnetwork` organization (`theproofnetwork/open-problems`, ported from google-deepmind/formal-conjectures):
 * anyone can name a theorem `Erdos142.erdos_142`, and the page must not lend a prize to their statement.
 */

/** How the challenge's statement stands to the problem the prize is for. */
export type PrizeRelation =
  /** It is the problem (one of its accepted forms). */
  | 'statement'
  /** It is stronger: a proof of it proves the problem. */
  | 'implies'
  /** A part, special case or variant: a proof of it alone may not win the prize. */
  | 'variant';

export interface Prize {
  /** The problem the prize is for, e.g. "Erdős Problem 142". */
  problem: string;
  /** As offered, in its currency: "$10,000", "£25", "¥120,000,000". */
  amount: string;
  /** Roughly in dollars, for an amount in another currency. */
  approx?: string;
  offeredBy: string;
  /** Where the offer and its rules are written down. */
  url: string;
  relation: PrizeRelation;
  /** What the prize's own rules ask beyond a proof, briefly. */
  rules?: string;
}

/** Only statements from repositories of this organization carry a prize. */
const TRUSTED_REPO = /^https:\/\/github\.com\/theproofnetwork\/[A-Za-z0-9._-]+$/i;

const CLAY_RULES = 'Clay awards it for a solution published in a refereed journal and still accepted two years later.';

function clay(problem: string, page: string, relation: PrizeRelation = 'statement'): Prize {
  return {
    problem,
    amount: '$1,000,000',
    offeredBy: 'the Clay Mathematics Institute',
    url: `https://www.claymath.org/millennium/${page}/`,
    relation,
    rules: CLAY_RULES,
  };
}

/** Prizes for named statements, by the full name of the Lean theorem. */
const BY_THEOREM: Record<string, Prize> = {
  // formal-conjectures, FormalConjectures/Millennium
  'ComplexityTheory.P_ne_NP': clay('P vs NP', 'p-vs-np'),
  'ComplexityTheory.NP_ne_coNP': clay('P vs NP', 'p-vs-np', 'implies'),
  'WeierstrassCurve.Affine.Rat.weakBSD': clay(
    'the Birch and Swinnerton-Dyer conjecture',
    'birch-and-swinnerton-dyer-conjecture',
  ),
  'WeierstrassCurve.Affine.NumberField.weakBSD': clay(
    'the Birch and Swinnerton-Dyer conjecture',
    'birch-and-swinnerton-dyer-conjecture',
    'implies',
  ),
  'NavierStokes.navier_stokes_existence_and_smoothness_R3': clay('the Navier–Stokes problem', 'navier-stokes-equation'),
  'NavierStokes.navier_stokes_existence_and_smoothness_periodic': clay(
    'the Navier–Stokes problem',
    'navier-stokes-equation',
  ),
  'RiemannHypothesis.riemann_hypothesis': clay('the Riemann Hypothesis', 'riemann-hypothesis'),
  'ERH.extended_riemann_hypothesis': clay('the Riemann Hypothesis', 'riemann-hypothesis', 'implies'),
  // Prove2Me's statements of the same problems
  'BSD.birch_swinnerton_dyer': clay('the Birch and Swinnerton-Dyer conjecture', 'birch-and-swinnerton-dyer-conjecture'),
  'HodgeConjecture.hodge_conjecture': clay('the Hodge conjecture', 'hodge-conjecture'),
  'YangMills.existence_and_mass_gap': clay('Yang–Mills existence and mass gap', 'yang-mills-the-maths-gap'),
  // Others
  'BealConjecture.beal_conjecture': {
    problem: 'the Beal conjecture',
    amount: '$1,000,000',
    offeredBy: 'Andrew Beal, held in trust by the American Mathematical Society',
    url: 'https://www.ams.org/beal-prize',
    relation: 'statement',
    rules: 'The AMS awards it for a solution published in a respected journal and accepted for two years.',
  },
  'CollatzConjecture.collatz_conjecture': {
    problem: 'the Collatz conjecture',
    amount: '¥120,000,000',
    approx: 'about $1M',
    offeredBy: 'Bakuage Co., Ltd.',
    url: 'https://mathprize.net/',
    relation: 'statement',
  },
};

/**
 * Erdős's prizes on problems still open, by problem number: from teorth/erdosproblems `data/problems.yaml`
 * (commit c1515ff, 3 Dec 2026), every problem with a prize whose status is open, open (Lean), falsifiable,
 * verifiable, decidable or not disprovable. Refresh it from there; drop a problem once it is solved.
 */
const ERDOS: Record<number, string> = {
  3: '$5,000',
  7: '$25',
  18: '$250',
  19: '$500',
  20: '$1,000',
  28: '$500',
  30: '$1,000',
  32: '$50',
  39: '$500',
  40: '$500',
  41: '$500',
  50: '$250',
  52: '$250',
  64: '$1,000',
  66: '$500',
  77: '$250',
  78: '$100',
  86: '$100',
  89: '$500',
  99: '$100',
  101: '$100',
  104: '$100',
  107: '$500',
  114: '$250',
  120: '$100',
  128: '$250',
  132: '$100',
  138: '$500',
  142: '$10,000',
  159: '$100',
  161: '$500',
  165: '$250',
  241: '$100',
  470: '$10',
  500: '$500',
  552: '$100',
  564: '$500',
  588: '$100',
  592: '$1,000',
  593: '$500',
  595: '$250',
  604: '$500',
  634: '$25',
  647: '£25',
  661: '$50',
  671: '$250',
  687: '$1,000',
  708: '$100',
  710: '₹2,000',
  711: '₹1,000',
  712: '$500',
  713: '$500',
  1029: '$100',
  1052: '$10',
  1135: '$500',
  1191: '$1,000',
};

/** `Erdos142.erdos_142` and its parts and variants (`Erdos142.erdos_142.variants.lower`, `Erdos18.erdos_18a`). */
const ERDOS_THEOREM = /^Erdos(\d+)\.erdos_(\d+)(.*)$/;

function erdos(theorem: string): Prize | null {
  const m = ERDOS_THEOREM.exec(theorem);
  if (!m || m[1] !== m[2]) return null;
  const n = Number(m[1]);
  const amount = ERDOS[n];
  if (!amount) return null;
  return {
    problem: `Erdős Problem ${n}`,
    amount,
    offeredBy: 'Paul Erdős',
    url: `https://www.erdosproblems.com/${n}`,
    relation: m[3] === '' ? 'statement' : 'variant',
  };
}

/** The prize a challenge's statement is (or bears on), if any. */
export function prizeFor(locator: { git: { repoUrl: string } | null; params: Record<string, unknown> }): Prize | null {
  if (!locator.git || !TRUSTED_REPO.test(locator.git.repoUrl)) return null;
  const theorem = locator.params.theorem;
  if (typeof theorem !== 'string') return null;
  return BY_THEOREM[theorem] ?? erdos(theorem);
}

const RANK: Record<PrizeRelation, number> = { statement: 0, implies: 1, variant: 2 };

/** The prize a problem's markets bear on most directly: a challenge that is the problem before one that is a variant. */
export function problemPrize(
  challenges: Array<{ locator: { git: { repoUrl: string } | null; params: Record<string, unknown> } }>,
): Prize | null {
  let best: Prize | null = null;
  for (const c of challenges) {
    const prize = prizeFor(c.locator);
    if (prize && (!best || RANK[prize.relation] < RANK[best.relation])) best = prize;
  }
  return best;
}
