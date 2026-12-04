import { hrefWith, joinWords } from './filters';
import { compactQed, showsAsZero, signedCompactMoney } from './format';
import { DEFAULT_INSTITUTION_SORT, institutionPath, institutionsPath, type InstitutionSort } from './institutions';
import { rankingPath } from './nav';
import { isRankingSort, type RankingSort } from './ranking';

/**
 * What sharing the rankings says and shows (#361): the text that goes with a link, the address of the preview image of
 * each page, and the figure a row of the image shows. Pure, so the pages and the image routes agree and it can be
 * tested. Nothing here is about one person: the text names an institution and its totals, and the ranking's own
 * public rows.
 */

/** The traders' ranking when the address says nothing. */
export const RANKING_DEFAULTS = { sort: 'netWorth', order: 'desc' } as const;

/** What the traders' ranking is asked for, as far as its preview image follows it. */
export interface RankingImageQuery {
  sort: RankingSort;
  order: 'asc' | 'desc';
  /** One institution's board, or `null` for everyone. */
  institution: string | null;
}

/**
 * The preview image of the traders' ranking for this state of the page: its address, by sort, order and the board.
 * Written the one way (`hrefWith`, a default left out), so each state has one address, one cached image. The image
 * follows one board at most: for several institutions at once, it shows everyone's, and a search for a trader isn't
 * followed, so the number of images stays small.
 */
export function rankingImagePath(q: RankingImageQuery): string {
  return hrefWith(
    `${rankingPath}/image`,
    { sort: q.sort, order: q.order, institution: q.institution },
    {},
    RANKING_DEFAULTS,
  );
}

/** The state a preview image address asks for: what isn't a sort or order the ranking has is the default. */
export function parseRankingImageQuery(params: URLSearchParams): RankingImageQuery {
  const sort = params.get('sort');
  const institution = params.getAll('institution');
  return {
    sort: isRankingSort(sort) ? sort : RANKING_DEFAULTS.sort,
    order: params.get('order') === 'asc' ? 'asc' : 'desc',
    institution: institution.length === 1 && institution[0].trim() ? institution[0].trim().slice(0, 200) : null,
  };
}

/** The preview image of the ranking of institutions, and what it asks for. */
export function institutionsImagePath(q: { sort: InstitutionSort; order: 'asc' | 'desc' }): string {
  return hrefWith(
    `${institutionsPath}/image`,
    { sort: q.sort, order: q.order },
    {},
    { sort: DEFAULT_INSTITUTION_SORT, order: 'desc' },
  );
}

/** The preview image of one institution's page. */
export function institutionImagePath(name: string): string {
  return `${institutionPath(name)}/image`;
}

/**
 * The text with a link to the traders' ranking: what it is ranked by and, when it is one board, which. Never the
 * search for a trader, which may be a person's name.
 */
export function rankingShareText(phrase: string, institutions: readonly string[]): string {
  const at = institutions.length > 0 ? `, ${joinWords(institutions, 'or')} only` : '';
  return `The qedmarket ranking by ${phrase}${at}`;
}

/** The text with a link to the ranking of institutions. */
export function institutionsShareText(phrase: string): string {
  return `Institutions on qedmarket, by ${phrase}`;
}

/**
 * The text with a link to an institution's page: its place by total gain, how many traders and what they
 * gained together ("ETH Zurich is number 3 on qedmarket, 12 traders, +1.2k $𝕚 total profit"). Totals only.
 */
export function institutionShareText(i: { name: string; rank: number; traders: number; gainMicro: bigint }): string {
  return `${i.name} is number ${i.rank} on qedmarket, ${i.traders} ${i.traders === 1 ? 'trader' : 'traders'}, ${signedCompactMoney(i.gainMicro)} total profit`;
}

/** A figure of the preview image: its text, and whether it is a gain or a loss. */
export interface Figure {
  text: string;
  tone: 'up' | 'down' | null;
}

/** A gain as the image writes it: "+51", "−1.2k", "0"; no currency sign, which the image's fonts may not draw. */
export function signedFigure(micro: bigint): Figure {
  if (showsAsZero(micro)) return { text: '0', tone: null };
  return micro > 0n ? { text: `+${compactQed(micro)}`, tone: 'up' } : { text: compactQed(micro), tone: 'down' };
}

/** The figure a ranking row shows under the column the ranking is sorted by. */
export function rankingFigure(
  sort: RankingSort,
  r: {
    netWorthMicro: bigint;
    realisedMicro: bigint | null;
    winRate: number | null;
    volumeMicro: bigint;
    openedMarkets: number;
    proofs: number;
  },
): Figure {
  switch (sort) {
    case 'netWorth':
      return { text: compactQed(r.netWorthMicro), tone: null };
    case 'realised':
      return r.realisedMicro === null ? { text: '—', tone: null } : signedFigure(r.realisedMicro);
    case 'winRate':
      return { text: r.winRate === null ? '—' : `${Math.round(r.winRate * 100)}%`, tone: null };
    case 'volume':
      return { text: compactQed(r.volumeMicro), tone: null };
    case 'opened':
      return { text: String(r.openedMarkets), tone: null };
    case 'proofs':
      return { text: String(r.proofs), tone: null };
  }
}

/** The traders' ranking as the page is asked for it. */
export interface RankingState {
  sort: RankingSort;
  order: 'asc' | 'desc';
  institutions: string[];
  trader: string | null;
}

/**
 * What sharing the traders' ranking sends, for the state its address names (`?sort=`, `?order=`, `?institution=`,
 * `?trader=`): the link, which keeps all of it, so "ETH Zurich only, by realised profit" opens as that; the text, which
 * names the order and the boards and no trader searched for; and the preview image.
 */
export function rankingShare(state: RankingState, phrase: string) {
  return {
    path: hrefWith(
      rankingPath,
      { sort: state.sort, order: state.order, institution: state.institutions, trader: state.trader },
      {},
      RANKING_DEFAULTS,
    ),
    text: rankingShareText(phrase, state.institutions),
    imagePath: rankingImagePath({
      sort: state.sort,
      order: state.order,
      institution: state.institutions.length === 1 ? state.institutions[0] : null,
    }),
  };
}

/** What sharing the ranking of institutions sends, for the order its address names. */
export function institutionsShare(
  state: { sort: InstitutionSort; order: 'asc' | 'desc'; find: string | null },
  phrase: string,
) {
  return {
    path: hrefWith(
      institutionsPath,
      { sort: state.sort, order: state.order, institution: state.find },
      {},
      { sort: DEFAULT_INSTITUTION_SORT, order: 'desc' },
    ),
    text: institutionsShareText(phrase),
    imagePath: institutionsImagePath(state),
  };
}
