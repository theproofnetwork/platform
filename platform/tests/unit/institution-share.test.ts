import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push() {} }),
  usePathname: () => '/',
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  notFound: () => {
    throw new Error('not found');
  },
}));

import { RankingSwitch } from '@/app/institutions/RankingSwitch';
import InstitutionsPage, { generateMetadata as institutionsMetadata } from '@/app/institutions/page';
import RankingPage, { generateMetadata as rankingMetadata } from '@/app/ranking/page';
import { ShareDialog } from '@/components/ShareDialog';
import { signedCompactMoney } from '@/lib/format';
import {
  institutionImagePath,
  institutionShareText,
  institutionsImagePath,
  institutionsShare,
  parseRankingImageQuery,
  rankingFigure,
  rankingImagePath,
  rankingShare,
  signedFigure,
} from '@/lib/ranking-share';
import { shareMetadata } from '@/server/share-metadata';

/** Issue #361: what the share button on the rankings and the institution pages is given, and the preview images' addresses. */

const U = 1_000_000n;

/** Every element of a tree of React elements whose type is `type`, without calling any component. */
function elementsOf(node: ReactNode, type: unknown, found: ReactElement<Record<string, unknown>>[] = []) {
  if (Array.isArray(node)) node.forEach((n) => elementsOf(n, type, found));
  else if (isValidElement<Record<string, unknown>>(node)) {
    if (node.type === type) found.push(node);
    elementsOf(node.props.children as ReactNode, type, found);
  }
  return found;
}

describe('what sharing the traders’ ranking sends (#361)', () => {
  it('F-361-AC1: the link keeps the order, the boards and the search; the text names the order and the boards only', () => {
    const share = rankingShare(
      { sort: 'realised', order: 'desc', institutions: ['ETH Zurich'], trader: null },
      'realised profit',
    );
    expect(share.path).toBe('/ranking?sort=realised&institution=ETH+Zurich');
    expect(share.text).toBe('The qedmarket ranking by realised profit, ETH Zurich only');
    expect(share.imagePath).toBe('/ranking/image?sort=realised&institution=ETH+Zurich');

    // The other direction and a search are in the link, as the page's address has them.
    const asc = rankingShare(
      { sort: 'proofs', order: 'asc', institutions: ['ETH Zurich', 'EPFL'], trader: 'ada' },
      'accepted proofs',
    );
    expect(asc.path).toBe('/ranking?sort=proofs&order=asc&institution=ETH+Zurich&institution=EPFL&trader=ada');
    // The text has no one's name, and the picture follows no search and no pair of boards: everyone's top five.
    expect(asc.text).toBe('The qedmarket ranking by accepted proofs, ETH Zurich or EPFL only');
    expect(asc.text).not.toContain('ada');
    expect(asc.imagePath).toBe('/ranking/image?sort=proofs&order=asc');
  });

  it('F-361-AC1: the ranking as it starts is the plain address and the plain image', () => {
    const share = rankingShare({ sort: 'netWorth', order: 'desc', institutions: [], trader: null }, 'net worth');
    expect(share.path).toBe('/ranking');
    expect(share.text).toBe('The qedmarket ranking by net worth');
    expect(share.imagePath).toBe('/ranking/image');
  });

  it('F-361-AC4: the image asks for a sort, an order and one board; anything else is the default, so a query makes no new image', () => {
    const q = (s: string) => parseRankingImageQuery(new URLSearchParams(s));
    expect(q('')).toEqual({ sort: 'netWorth', order: 'desc', institution: null });
    expect(q('sort=bogus&order=sideways&x=1')).toEqual({ sort: 'netWorth', order: 'desc', institution: null });
    expect(q('sort=winRate&order=asc&institution=EPFL')).toEqual({
      sort: 'winRate',
      order: 'asc',
      institution: 'EPFL',
    });
    // Several boards, or a blank one, are everyone's.
    expect(q('institution=A&institution=B').institution).toBeNull();
    expect(q('institution=%20').institution).toBeNull();
    expect(q(`institution=${'x'.repeat(500)}`).institution).toHaveLength(200);
    // One address for one state, whatever order the query came in.
    expect(rankingImagePath(q('institution=EPFL&order=asc&sort=winRate'))).toBe(
      '/ranking/image?sort=winRate&order=asc&institution=EPFL',
    );
    expect(rankingImagePath(q('sort=netWorth&order=desc'))).toBe('/ranking/image');
  });

  it('F-361-AC4: a row of the image shows the figure of the column the ranking is sorted by', () => {
    const row = {
      netWorthMicro: 1_234n * U,
      realisedMicro: -51n * U,
      winRate: 0.6,
      volumeMicro: 9_900n * U,
      openedMarkets: 3,
      proofs: 7,
    };
    expect(rankingFigure('netWorth', row)).toEqual({ text: '1.2k', tone: null });
    expect(rankingFigure('realised', row)).toEqual({ text: '−51', tone: 'down' });
    expect(rankingFigure('realised', { ...row, realisedMicro: 120n * U })).toEqual({ text: '+120', tone: 'up' });
    expect(rankingFigure('realised', { ...row, realisedMicro: null })).toEqual({ text: '—', tone: null });
    expect(rankingFigure('winRate', row)).toEqual({ text: '60%', tone: null });
    expect(rankingFigure('winRate', { ...row, winRate: null }).text).toBe('—');
    expect(rankingFigure('volume', row).text).toBe('9.9k');
    expect(rankingFigure('opened', row).text).toBe('3');
    expect(rankingFigure('proofs', row).text).toBe('7');
    expect(signedFigure(0n)).toEqual({ text: '0', tone: null });
    expect(signedFigure(1n)).toEqual({ text: '0', tone: null });
  });
});

describe('what sharing the institutions sends (#361)', () => {
  it('F-361-AC3: an institution’s text is its place, its traders and its total, nothing about one person', () => {
    const text = institutionShareText({ name: 'ETH Zurich', rank: 3, traders: 12, gainMicro: 1_200n * U });
    expect(text).toBe(
      `ETH Zurich is number 3 on qedmarket, 12 traders, ${signedCompactMoney(1_200n * U)} total profit`,
    );
    expect(text).toMatch(/^ETH Zurich is number 3 on qedmarket, 12 traders, \+1\.2k\s\$𝕚 total profit$/);
    expect(institutionShareText({ name: 'Small College', rank: 1, traders: 1, gainMicro: -40n * U })).toContain(
      '1 trader, −40',
    );
  });

  it('F-361-AC2: the ranking of institutions is shared as its address says, with its image', () => {
    // The default is the total gain: its address and its image have no query.
    expect(institutionsShare({ sort: 'total', order: 'desc', find: null }, 'total gain')).toEqual({
      path: '/institutions',
      text: 'Institutions on qedmarket, by total gain',
      imagePath: '/institutions/image',
    });
    const average = institutionsShare({ sort: 'average', order: 'asc', find: 'eth' }, 'average gain per trader');
    expect(average.path).toBe('/institutions?sort=average&order=asc&institution=eth');
    expect(average.imagePath).toBe('/institutions/image?sort=average&order=asc');
    expect(institutionsImagePath({ sort: 'proofs', order: 'desc' })).toBe('/institutions/image?sort=proofs');
  });

  it('F-361-AC3: an institution’s image is under its page, named as the page is', () => {
    expect(institutionImagePath('ETH Zurich')).toBe('/institutions/ETH%20Zurich/image');
    expect(institutionImagePath('A/B & C')).toBe('/institutions/A%2FB%20%26%20C/image');
  });
});

describe('the share button of each page (#361)', () => {
  it('F-361-AC1: the ranking’s button gets the link with the page’s own filter and sort, and the text', async () => {
    const page = await RankingPage({
      searchParams: Promise.resolve({ institution: 'ETH Zurich', sort: 'realised', order: 'asc', trader: 'ada' }),
    });
    const [share] = elementsOf(page, ShareDialog);
    expect(share.props.url).toBe('http://test.local/ranking?sort=realised&order=asc&institution=ETH+Zurich&trader=ada');
    expect(share.props.text).toBe('The qedmarket ranking by realised profit, ETH Zurich only');
    // The dialog as it is: the link and the text. The picture is what the link unfurls to (below).
    expect(share.props.extras).toBeUndefined();
    // Unfiltered: the plain address.
    const plain = await RankingPage({ searchParams: Promise.resolve({}) });
    expect(elementsOf(plain, ShareDialog)[0].props.url).toBe('http://test.local/ranking');
  });

  it('F-361-AC2: the ranking of institutions’ button gets its order', async () => {
    const page = await InstitutionsPage({ searchParams: Promise.resolve({ sort: 'average' }) });
    const [share] = elementsOf(page, ShareDialog);
    expect(share.props.url).toBe('http://test.local/institutions?sort=average');
    expect(share.props.text).toBe('Institutions on qedmarket, by average gain per trader');
    expect(share.props.extras).toBeUndefined();
    // Without an order: the total gain, at the plain address.
    const plain = elementsOf(await InstitutionsPage({ searchParams: Promise.resolve({}) }), ShareDialog)[0];
    expect(plain.props.url).toBe('http://test.local/institutions');
    expect(plain.props.text).toBe('Institutions on qedmarket, by total gain');
  });

  it('F-361-AC1: a pasted link unfurls with the page’s image: og:image and the large card point at it', async () => {
    const ranking = await rankingMetadata({
      searchParams: Promise.resolve({ institution: 'EPFL', sort: 'winRate' }),
    });
    const image = (ranking.openGraph?.images as { url: string; width: number; height: number }[])[0];
    expect(image).toMatchObject({
      url: 'http://test.local/ranking/image?sort=winRate&institution=EPFL',
      width: 1200,
      height: 630,
    });
    expect(ranking.openGraph?.url).toBe('http://test.local/ranking?sort=winRate&institution=EPFL');
    expect(ranking.twitter).toMatchObject({ card: 'summary_large_image' });
    expect(((ranking.twitter as { images: { url: string }[] }).images ?? [])[0].url).toBe(image.url);
    expect(ranking.title).toBe('Ranking · qedmarket');

    const institutions = await institutionsMetadata({ searchParams: Promise.resolve({}) });
    expect((institutions.openGraph?.images as { url: string }[])[0].url).toBe('http://test.local/institutions/image');
    expect(institutions.title).toBe('Institutions · qedmarket');
  });

  it('F-361-AC3: the tags of an institution’s page point at its image, by its name', () => {
    const meta = shareMetadata({
      title: 'ETH Zurich · qedmarket',
      description: 'd',
      path: '/institutions/ETH%20Zurich',
      imagePath: institutionImagePath('ETH Zurich'),
      alt: 'a',
    });
    expect(meta.openGraph?.url).toBe('http://test.local/institutions/ETH%20Zurich');
    expect((meta.openGraph?.images as { url: string }[])[0].url).toBe(
      'http://test.local/institutions/ETH%20Zurich/image',
    );
  });

  it('F-361-AC1: the share row is the two rankings and the button after them', () => {
    const html = renderToStaticMarkup(
      createElement(RankingSwitch, { current: 'institutions' }, createElement('span', { id: 'share' })),
    );
    expect(html.indexOf('Traders')).toBeLessThan(html.indexOf('Institutions'));
    expect(html.indexOf('Institutions')).toBeLessThan(html.indexOf('id="share"'));
    expect(html).toMatch(/<a [^>]*aria-current="page"[^>]*>Institutions<\/a>/);
  });
});
