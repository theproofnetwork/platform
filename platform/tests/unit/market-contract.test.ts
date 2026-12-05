import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ContractBody, MarketContract, reportHref } from '@/app/problems/[slug]/MarketContract';
import type { MarketJson } from '@/components/market-types';
import { imagePackageUrl } from '@/lib/image-link';

const COMMIT = 'a'.repeat(40);
const VCOMMIT = 'b'.repeat(40);
const TREE = 'c'.repeat(64);
const BUNDLE = 'd'.repeat(64);
const VSHA = 'e'.repeat(64);
const IMAGE = `ghcr.io/theproofnetwork/lean@sha256:${'f'.repeat(64)}`;

const market: MarketJson = {
  id: '11111111-2222-3333-4444-555555555555',
  slug: 'collatz-2027',
  url: 'http://test.local/problems/100?market=x',
  kind: 'solved_by',
  problem: { id: 'p', number: 100, slug: 'collatz', title: 'Collatz', url: 'http://test.local/problems/100', tags: [] },
  label: 'by 31 Jan 2027',
  question: 'Collatz solved by 31 Jan 2027?',
  status: 'open',
  creatorBanned: false,
  challenge: {
    id: 'c',
    slug: 'collatz',
    title: 'Collatz',
    creatorBanned: false,
    sourceUrl: `https://github.com/o/challenges/blob/${COMMIT}/Challenges/Collatz.lean`,
    locator: {
      git: { repoUrl: 'https://github.com/o/challenges', commit: COMMIT },
      params: { module: 'Challenges.Collatz', theorem: 'collatz' },
    },
    snapshot: { commit: COMMIT, sha256: TREE, bundleSha256: BUNDLE },
    sources: null,
    createdAt: '2026-10-01T09:00:00.000Z',
  },
  verifier: {
    id: 'v',
    slug: 'lean',
    name: 'Lean 4',
    locator: {
      git: { repoUrl: 'https://github.com/o/verifiers', commit: VCOMMIT, sha256: VSHA },
      folder: 'verifiers/lean',
      image: IMAGE,
    },
    official: true,
    versions: {},
  },
  dueAt: '2027-01-31T23:59:59.000Z',
  maker: 'lmsr',
  b: 144269504,
  collateralMicro: '100000000',
  gifted: false,
  sponsoredCollateralMicro: '0',
  creatorFeeShareBps: 0,
  outcomes: [],
  volumeMicro: '0',
  orderCount: 0,
  lastTradeAt: null,
  resolvedOutcome: null,
  resolvedAt: null,
  solution: null,
  resubmitUntil: null,
  pause: null,
  voided: null,
  createdAt: '2026-11-01T10:00:00.000Z',
};

describe('a market’s contract', () => {
  it('I62: shows everything the market is pinned to', () => {
    const html = renderToStaticMarkup(createElement(ContractBody, { market }));
    for (const pinned of [
      market.id,
      'solved_by',
      '2027-01-31 23:59:59 UTC',
      'Challenges.Collatz',
      'collatz',
      COMMIT,
      TREE,
      BUNDLE,
      VCOMMIT,
      VSHA,
      'verifiers/lean',
      IMAGE,
      '144269504',
    ])
      expect(html).toContain(pinned);
    expect(html).toContain(`href="https://github.com/o/challenges/commit/${COMMIT}"`);
    expect(html).toContain(`href="https://github.com/o/verifiers/tree/${VCOMMIT}/verifiers/lean"`);
    expect(html).toContain(`href="/api/v1/markets/${market.id}"`);
  });

  it('I62: a challenge without a repository or snapshot shows neither', () => {
    const bare = {
      ...market,
      challenge: { ...market.challenge, sourceUrl: null, locator: { git: null, params: {} }, snapshot: null },
    };
    const html = renderToStaticMarkup(createElement(ContractBody, { market: bare }));
    expect(html).not.toContain(TREE);
    expect(html).not.toContain('github.com/o/challenges');
  });

  it('I62: a link that is not plain https is shown as text', () => {
    const odd = {
      ...market,
      verifier: {
        ...market.verifier,
        locator: {
          ...market.verifier.locator,
          git: { ...market.verifier.locator.git, repoUrl: 'javascript:alert(1)' },
        },
      },
    };
    const html = renderToStaticMarkup(createElement(ContractBody, { market: odd }));
    expect(html).not.toContain('href="javascript:');
  });

  it('I62: "report a problem" mails contracts@ with the market filled in', () => {
    const href = reportHref(market);
    expect(href.startsWith('mailto:contracts@qedmarket.com?subject=')).toBe(true);
    const params = new URLSearchParams(href.slice(href.indexOf('?') + 1));
    expect(params.get('subject')).toBe('Contract problem: Collatz solved by 31 Jan 2027?');
    const body = params.get('body')!;
    for (const s of [market.id, market.url, '2027-01-31 23:59:59 UTC', `collatz @ ${COMMIT}`, `lean @ ${VCOMMIT}`])
      expect(body).toContain(s);
    // Spaces are %20, not "+", which mail clients would show literally.
    expect(href).not.toContain('+');
    const html = renderToStaticMarkup(createElement(ContractBody, { market }));
    expect(html).toContain('>report a problem</a>');
    expect(html).toContain('href="mailto:contracts@qedmarket.com?subject=');
  });

  it('I148: says verification uses our copy at the commit, when it was taken and its bundle hash', () => {
    const html = renderToStaticMarkup(createElement(ContractBody, { market }));
    expect(html).toContain('qedmarket’s own copy</a> of this repository at commit');
    expect(html).toContain('>aaaaaaa<');
    expect(html).toContain('taken on 1 Oct 2026 when the challenge was created');
    expect(html).toContain(`(bundle sha256 <span class="font-mono break-all">${BUNDLE}</span>)`);
    expect(html).toContain('Our copy');
    expect(html).toContain('taken 2026-10-01 09:00:00 UTC');
  });

  it('I148: every GitHub link is the original, which may have changed or been deleted since', () => {
    const html = renderToStaticMarkup(createElement(ContractBody, { market }));
    // The saved copy is the source; GitHub's is "original source", second.
    expect(html).toContain(
      `<a href="/problems/100/source?challenge=c" class="underline">saved copy</a> · <a href="${market.challenge.sourceUrl}"`,
    );
    expect(html).toContain('original source ↗');
    expect(html).not.toContain('>github.com/o/challenges</a>');
    // No long note about what a commit id guarantees (#158): the link's label and hint say it.
    expect(html).not.toContain('a commit id can’t change');
    // Each link to GitHub says so on hover too.
    const links = html.match(/<a [^>]*href="https:\/\/github\.com[^"]*"[^>]*>/g) ?? [];
    expect(links.length).toBeGreaterThan(3);
    for (const a of links) expect(a).toContain('title="The original on GitHub.');
    // The verifier: what runs is its image, the repository only its source.
    expect(html).toContain('What runs is the image, pinned by its digest. The repository is its source.');
  });

  it('I148: a challenge from before copies were kept says it has none', () => {
    const old = { ...market, challenge: { ...market.challenge, snapshot: null } };
    const html = renderToStaticMarkup(createElement(ContractBody, { market: old }));
    expect(html).toContain('qedmarket kept no copy of this repository at commit');
    expect(html).toContain('the challenge is from before copies were kept.');
    expect(html).not.toContain('Verification uses');
    expect(html).toContain('may have changed or been deleted since');
  });

  it('I62: closed, it is a small "Contract" link that opens a dialog', () => {
    const html = renderToStaticMarkup(createElement(MarketContract, { market }));
    expect(html).toMatch(/<button type="button" aria-haspopup="dialog" aria-expanded="false"[^>]*>Contract<\/button>/);
    // Its content is mounted only once opened.
    expect(html).not.toContain(TREE);
  });
});

/** The content of the `n`th row (from 0) of the contract with this label; a label can come twice, challenge then verifier. */
function row(html: string, label: string, n = 0): string {
  const rows = [...html.matchAll(new RegExp(`<dt[^>]*>${label}</dt><dd[^>]*>(.*?)</dd>`, 'g'))];
  return rows[n]?.[1] ?? '';
}

describe('#227: what the contract names, it links', () => {
  const SAVED = '<a href="/problems/100/source?challenge=c" class="underline">saved copy</a> · ';

  it('F-227-AC1: the challenge’s Repository and Commit rows link our saved copy first and the original second', () => {
    const html = renderToStaticMarkup(createElement(ContractBody, { market }));
    const repository = row(html, 'Repository');
    const commit = row(html, 'Commit');
    expect(repository).toContain(`${SAVED}<a href="https://github.com/o/challenges"`);
    expect(commit).toContain(`${SAVED}<a href="https://github.com/o/challenges/commit/${COMMIT}"`);
    for (const r of [repository, commit]) {
      expect(r.indexOf('saved copy')).toBeLessThan(r.indexOf('original source ↗'));
      // The original is marked and says so on hover.
      expect(r).toMatch(/title="The original on GitHub\.[^"]*">original source ↗<\/a>/);
    }
    // The Source row keeps both, as before.
    expect(row(html, 'Source')).toContain(`${SAVED}<a href="${market.challenge.sourceUrl}"`);
  });

  it('F-227-AC1: the verifier’s rows have no saved copy to link, and no repository means no saved-copy link', () => {
    const html = renderToStaticMarkup(createElement(ContractBody, { market }));
    expect(row(html, 'Repository', 1)).not.toContain('saved copy');
    expect(row(html, 'Commit', 1)).not.toContain('saved copy');
    expect(row(html, 'Repository', 1)).toContain('href="https://github.com/o/verifiers"');
    const bare = {
      ...market,
      challenge: { ...market.challenge, sourceUrl: null, locator: { git: null, params: {} }, snapshot: null },
    };
    expect(renderToStaticMarkup(createElement(ContractBody, { market: bare }))).not.toContain('saved copy');
  });

  it('F-227-AC2: an image on ghcr.io links its package page on GitHub', () => {
    const html = renderToStaticMarkup(createElement(ContractBody, { market }));
    const image = row(html, 'Image');
    expect(image).toContain(IMAGE);
    expect(image).toMatch(
      /<a href="https:\/\/github\.com\/orgs\/theproofnetwork\/packages\/container\/package\/lean"[^>]*>package page ↗<\/a>/,
    );
  });

  it('F-227-AC2: an image on another registry has no link', () => {
    for (const image of [
      `docker.io/library/lean@sha256:${'f'.repeat(64)}`,
      `quay.io/theproofnetwork/lean@sha256:${'f'.repeat(64)}`,
      `ghcr.io.evil.example/theproofnetwork/lean@sha256:${'f'.repeat(64)}`,
    ]) {
      const other = { ...market, verifier: { ...market.verifier, locator: { ...market.verifier.locator, image } } };
      const html = renderToStaticMarkup(createElement(ContractBody, { market: other }));
      expect(row(html, 'Image'), image).not.toContain('<a ');
      expect(row(html, 'Image'), image).toContain(image);
    }
  });

  it('F-227-AC2: the package page is at github.com/orgs/<org>/packages/container/package/<name>', () => {
    const digest = `@sha256:${'f'.repeat(64)}`;
    const page = (name: string) => `https://github.com/orgs/theproofnetwork/packages/container/package/${name}`;
    expect(imagePackageUrl(`ghcr.io/theproofnetwork/lean-build${digest}`)).toBe(page('lean-build'));
    expect(imagePackageUrl('ghcr.io/theproofnetwork/lean-check')).toBe(page('lean-check'));
    // A tag is not part of the package's name; a name of several segments is one name, its slashes encoded.
    expect(imagePackageUrl(`ghcr.io/theproofnetwork/lean-check:v2${digest}`)).toBe(page('lean-check'));
    expect(imagePackageUrl(`ghcr.io/theproofnetwork/tools/lean${digest}`)).toBe(page('tools%2Flean'));
    for (const not of [
      `docker.io/theproofnetwork/lean${digest}`,
      `ghcr.io/theproofnetwork${digest}`,
      `ghcr.io//lean${digest}`,
      `ghcr.io/theproofnetwork/../lean${digest}`,
      `ghcr.io/theproofnetwork/a//b${digest}`,
      `http://ghcr.io/theproofnetwork/lean${digest}`,
      'ghcr.io/theproofnetwork/lean@sha256:short',
      `xghcr.io/theproofnetwork/lean${digest}`,
      '',
    ])
      expect(imagePackageUrl(not), not).toBeNull();
  });
});
