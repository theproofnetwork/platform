import { coarseNearestMicro, coarseStakeMicro } from './stake';

/**
 * Institutions as a page, a comparison and a ranking (#362): the paths, and the sums, averages, sorts and ranks that
 * need no database. Pure and client-safe. The numbers come from `server/institution-stats.ts`.
 */

/** The ranking of institutions (#362). */
export const institutionsPath = '/institutions';
/** The institutions side by side, up to {@link COMPARE_MAX} of them named in `a`, `b`, `c`, `d`. */
export const compareInstitutionsPath = '/institutions/compare';

/** One institution's page: its name as one path segment. */
export function institutionPath(name: string): string {
  return `${institutionsPath}/${encodeURIComponent(name)}`;
}

/** How many institutions the comparison holds, and the parameters that name them. */
export const COMPARE_KEYS = ['a', 'b', 'c', 'd'] as const;
export const COMPARE_MAX = COMPARE_KEYS.length;

/** The comparison of these institutions (the first {@link COMPARE_MAX}), each under its own letter. */
export function comparePath(names: readonly string[]): string {
  const query = new URLSearchParams();
  names.slice(0, COMPARE_MAX).forEach((name, i) => query.set(COMPARE_KEYS[i], name));
  const q = query.toString();
  return q ? `${compareInstitutionsPath}?${q}` : compareInstitutionsPath;
}

/**
 * What the institutions can be ranked by, in the table's column order: the total gain (the default), the average gain
 * per trader (which a big institution does not win by size alone), the accepted proofs.
 */
export const INSTITUTION_SORTS = ['total', 'average', 'proofs'] as const;
export type InstitutionSort = (typeof INSTITUTION_SORTS)[number];

/** The order the ranking starts with, and the one a place without a stated order is under: the total gain. */
export const DEFAULT_INSTITUTION_SORT: InstitutionSort = 'total';

/** What each order is called in a sentence: "by total gain". */
export const INSTITUTION_SORT_PHRASES: Record<InstitutionSort, string> = {
  total: 'total gain',
  average: 'average gain per trader',
  proofs: 'accepted proofs',
};

export function isInstitutionSort(v: unknown): v is InstitutionSort {
  return typeof v === 'string' && (INSTITUTION_SORTS as readonly string[]).includes(v);
}

/**
 * What the accounts of one institution add up to, exactly: every account the ranking counts (the house's, the
 * platform's and the admins' are not), the people who hide their institution included (#370): hidden, not left out.
 */
export interface InstitutionTotals {
  name: string;
  /** How many accounts are from it. */
  traders: number;
  /** The sum of what each earned: net worth minus what it was given. */
  gainMicro: bigint;
  /** Submissions that passed. */
  proofs: number;
  /** Their orders in every market, by size. */
  volumeMicro: bigint;
}

/** One account's part of its institution's totals. */
export interface AccountFigures {
  institution: string;
  /** Cash plus what its open positions would sell for now. */
  netWorthMicro: bigint;
  /** What it was given: grants and transfers. */
  fundedMicro: bigint;
  proofs: number;
  volumeMicro: bigint;
}

/** The institutions' totals, from their accounts; an institution without an account has none. Ordered by name. */
export function totalsOf(accounts: readonly AccountFigures[]): InstitutionTotals[] {
  const by = new Map<string, InstitutionTotals>();
  for (const a of accounts) {
    const t = by.get(a.institution) ?? { name: a.institution, traders: 0, gainMicro: 0n, proofs: 0, volumeMicro: 0n };
    t.traders += 1;
    t.gainMicro += a.netWorthMicro - a.fundedMicro;
    t.proofs += a.proofs;
    t.volumeMicro += a.volumeMicro;
    by.set(a.institution, t);
  }
  return [...by.values()].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
}

/** The average gain per trader, to the nearest micro-unit (halves away from zero); 0 for no traders. */
export function averageGainMicro(t: Pick<InstitutionTotals, 'gainMicro' | 'traders'>): bigint {
  if (t.traders <= 0) return 0n;
  const n = BigInt(t.traders);
  const half = n / 2n;
  return t.gainMicro >= 0n ? (t.gainMicro + half) / n : -((-t.gainMicro + half) / n);
}

/** Which of two is more, by `sort`: negative when `a` has more. Exact: the averages compare cross-multiplied. */
function moreFirst(a: InstitutionTotals, b: InstitutionTotals, sort: InstitutionSort): number {
  if (sort === 'proofs') return b.proofs - a.proofs;
  if (sort === 'total') return b.gainMicro === a.gainMicro ? 0 : b.gainMicro > a.gainMicro ? 1 : -1;
  // gain/traders compared without dividing: a.gain * b.traders against b.gain * a.traders (traders are never 0).
  const x = a.gainMicro * BigInt(Math.max(b.traders, 1));
  const y = b.gainMicro * BigInt(Math.max(a.traders, 1));
  return x === y ? 0 : y > x ? 1 : -1;
}

/** What the institutions are listed with: the amounts to two significant figures, as the traders' ranking has them. */
export interface InstitutionRow {
  /** Its place under `sort`, the most first, from 1; institutions with the same figure share a place. */
  rank: number;
  name: string;
  traders: number;
  /** The total, to two significant figures (#78: nothing finer is published). */
  gainMicro: bigint;
  /** Per trader, to two significant figures. */
  averageGainMicro: bigint;
  proofs: number;
  volumeMicro: bigint;
}

/**
 * The institutions ranked by `sort`, the most first, ties by name: each with its rank (a tie shares the place, 1, 2,
 * 2, 4). `order: 'asc'` lists the same ranks the least first. The amounts shown are coarsened as the traders' are
 * (`lib/stake.ts`): an institution with one trader is that trader's numbers, and no exact figure of an account is
 * published (#78). The order is decided on the exact ones.
 */
export function institutionRows(
  totals: readonly InstitutionTotals[],
  sort: InstitutionSort = DEFAULT_INSTITUTION_SORT,
  order: 'asc' | 'desc' = 'desc',
): InstitutionRow[] {
  const sorted = [...totals].sort((a, b) => moreFirst(a, b, sort) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // A tie shares the place of the first of its run.
  let rank = 1;
  const rows = sorted.map((t, i) => {
    if (i > 0 && moreFirst(sorted[i - 1], t, sort) !== 0) rank = i + 1;
    return {
      rank,
      name: t.name,
      traders: t.traders,
      gainMicro: coarseNearestMicro(t.gainMicro),
      averageGainMicro: coarseNearestMicro(averageGainMicro(t)),
      proofs: t.proofs,
      volumeMicro: coarseStakeMicro(t.volumeMicro),
    };
  });
  return order === 'asc' ? rows.reverse() : rows;
}

/** Where one institution stands under each of the sorts, out of `of`; `null` if it is not among them. */
export function ranksOf(
  totals: readonly InstitutionTotals[],
  name: string,
): { total: number; average: number; proofs: number; of: number } | null {
  if (!totals.some((t) => t.name === name)) return null;
  const rankUnder = (sort: InstitutionSort) => institutionRows(totals, sort).find((r) => r.name === name)!.rank;
  return { total: rankUnder('total'), average: rankUnder('average'), proofs: rankUnder('proofs'), of: totals.length };
}

/** The names asked for in the comparison's parameters: trimmed, without blanks and repeats, in order, at most four. */
export function namesToCompare(params: Partial<Record<(typeof COMPARE_KEYS)[number], string | string[] | undefined>>) {
  const out: string[] = [];
  for (const key of COMPARE_KEYS) {
    const raw = params[key];
    const name = (Array.isArray(raw) ? raw[0] : raw)?.trim().slice(0, 200);
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * The institution a path segment names, among `names`, or null: the segment as it came, or decoded once if it is
 * still encoded (an institution's name may hold a `%`, so the exact name is tried first).
 */
export function institutionOfSegment(segment: string, names: readonly string[]): string | null {
  const tries = [segment];
  try {
    tries.push(decodeURIComponent(segment));
  } catch {
    // Not encoded text: only the segment as given can be a name.
  }
  return tries.find((t) => names.includes(t)) ?? null;
}
