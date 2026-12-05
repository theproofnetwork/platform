import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SubmitLive, type SubmitInitial } from '@/app/problems/[slug]/submit/SubmitLive';
import type { MarketJson } from '@/components/market-types';
import type { VerifierStatus } from '@/lib/submissions';

// The form keeps what is typed through sign-in (#140), which reads the router.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push() {}, refresh() {} }), usePathname: () => '/' }));

/** The submit page while its statement's verifier can't run (issue #82): a notice, never the form. */

const market: MarketJson = {
  id: '11111111-2222-3333-4444-555555555555',
  slug: 'collatz-2099',
  url: 'http://test.local/problems/100?market=x',
  kind: 'solved_by',
  problem: { id: 'p', number: 100, slug: 'collatz', title: 'Collatz', url: 'http://test.local/problems/100', tags: [] },
  label: 'by 31 Jan 2099',
  question: 'Collatz solved by 31 Jan 2099?',
  status: 'open',
  creatorBanned: false,
  challenge: {
    id: 'c',
    slug: 'collatz',
    title: 'Collatz',
    creatorBanned: false,
    sourceUrl: `https://github.com/o/challenges/blob/${'a'.repeat(40)}/Challenges/Collatz.lean`,
    locator: {
      git: { repoUrl: 'https://github.com/o/challenges', commit: 'a'.repeat(40) },
      params: { module: 'Challenges.Collatz', theorem: 'collatz' },
    },
    snapshot: { commit: 'a'.repeat(40), sha256: 'c'.repeat(64), bundleSha256: 'd'.repeat(64) },
    sources: null,
    createdAt: '2026-11-28T09:00:00.000Z',
  },
  verifier: {
    id: 'v',
    slug: 'lean',
    name: 'Lean 4',
    locator: {
      git: { repoUrl: 'https://github.com/o/verifiers', commit: 'b'.repeat(40), sha256: 'e'.repeat(64) },
      folder: 'verifiers/lean',
      image: `ghcr.io/theproofnetwork/lean@sha256:${'f'.repeat(64)}`,
    },
    official: true,
    versions: {},
  },
  dueAt: '2099-01-31T23:59:59.000Z',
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

const render = (status: VerifierStatus, signedIn: boolean) => {
  const initial: SubmitInitial = {
    problem: { id: 'p', number: 100, title: 'Collatz', url: '/problems/100', markets: [market] },
    statements: {},
    methods: {
      v: {
        repository: {
          source: 'repository',
          entrypoint: 'verify',
          fields: {},
          presentation: { label: 'A repository' },
        },
      },
    },
    challengeFields: { v: {} },
    verifiers: { v: status },
    submissions: { items: [], nextCursor: null },
    viewer: { signedIn, positions: [] },
  };
  return renderToStaticMarkup(createElement(SubmitLive, { initial }));
};

describe('the submit page’s notice (issue #82)', () => {
  it.each([true, false])(
    'issue #82 shows a blocked verifier’s notice and reason, and no form (signed in: %s)',
    (signedIn) => {
      const html = render({ state: 'blocked', reason: 'dishonest' }, signedIn);
      expect(html).toContain('No submissions for now');
      expect(html).toContain('was blocked by the operators (dishonest)');
      expect(html).not.toContain('aria-label="Submit a proof"');
      expect(html).not.toContain('Sign in to submit');
    },
  );

  it.each([true, false])(
    'issue #82 shows a failed verifier’s notice and reason, and no form (signed in: %s)',
    (signedIn) => {
      const html = render({ state: 'failed', reason: 'lean: image_not_found' }, signedIn);
      expect(html).toContain('No submissions for now');
      expect(html).toContain('can’t run right now (lean: image_not_found)');
      expect(html).not.toContain('aria-label="Submit a proof"');
      expect(html).not.toContain('Sign in to submit');
    },
  );

  it('issue #82 shows no notice while the verifier is ready', () => {
    const html = render({ state: 'ready', reason: null }, false);
    expect(html).not.toContain('No submissions for now');
    expect(html).toContain('Sign in to submit');
  });
});
