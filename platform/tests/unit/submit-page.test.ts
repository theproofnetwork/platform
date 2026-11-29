import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// Rendered outside Next: the form only needs a router to go to the submission with.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push() {}, refresh() {} }), usePathname: () => '/' }));
import { SubmitLive, type SubmitInitial } from '@/app/problems/[slug]/submit/SubmitLive';
import type { MarketJson } from '@/components/market-types';
import type { Statement } from '@/lib/statement';

const COMMIT = 'a'.repeat(40);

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
    sourceUrl: null,
    locator: { git: { repoUrl: 'https://github.com/o/challenges', commit: COMMIT }, params: {} },
    snapshot: null,
  },
  verifier: {
    id: 'v',
    slug: 'lean',
    name: 'Lean 4',
    locator: {
      git: { repoUrl: 'https://github.com/o/verifiers', commit: 'b'.repeat(40), sha256: 'e'.repeat(64) },
      folder: 'verifiers/lean',
      image: `ghcr.io/x/lean@sha256:${'f'.repeat(64)}`,
    },
    official: true,
    versions: {},
  },
  dueAt: '2099-01-31T23:59:59.000Z',
  b: 144269504,
  collateralMicro: '100000000',
  outcomes: [],
  volumeMicro: '0',
  orderCount: 0,
  lastTradeAt: null,
  resolvedOutcome: null,
  resolvedAt: null,
  solution: null,
  createdAt: '2026-11-01T10:00:00.000Z',
};

const statement: Statement = {
  code: 'theorem collatz (n : ℕ) : ∃ k, f^[k] n = 1 := by\n  sorry',
  startLine: 12,
  truncated: false,
  found: true,
  module: 'Challenges.Collatz',
  commit: COMMIT,
  url: `https://github.com/o/challenges/blob/${COMMIT}/Challenges/Collatz.lean#L12-L13`,
  totalLines: 40,
} as Statement;

const initial = (statements: SubmitInitial['statements']): SubmitInitial => ({
  verifiers: {},
  problem: {
    id: 'p',
    number: 100,
    title: 'The Collatz <i>conjecture</i>',
    url: '/problems/100',
    markets: [market],
  },
  fields: {},
  statements,
  submissions: { items: [], nextCursor: null },
  viewer: { signedIn: true, positions: [] },
});

const render = (statements: SubmitInitial['statements']) =>
  renderToStaticMarkup(createElement(SubmitLive, { initial: initial(statements) }));

describe('the Submit page shows what a proof is for (#78: the challenge page’s title and statement box)', () => {
  it('I78: the problem’s title is the heading, under its short id linking back to the problem', () => {
    const html = render({ c: statement });
    expect(html).toMatch(/<h1[^>]*>The Collatz &lt;i&gt;conjecture&lt;\/i&gt;<\/h1>/);
    expect(html).toMatch(/<a [^>]*href="\/problems\/100"[^>]*>← P100<\/a>/);
    expect(html).toContain('Submit a proof');
  });

  it('I78: the statement box shows the Lean statement a proof must prove, with its line numbers and source link', () => {
    const html = render({ c: statement });
    expect(html).toContain('<figure');
    expect(html).toContain('theorem collatz (n : ℕ)');
    expect(html).toContain('>12<');
    expect(html).toContain('>13<');
    expect(html).toContain(`href="${statement.url}"`);
    expect(html).toContain('view full source (40 lines)');
    // Above the form.
    expect(html.indexOf('<figure')).toBeLessThan(html.indexOf('aria-label="Submit a proof"'));
  });

  it('I78: without a statement to show (its file couldn’t be read), the page has no box and still the form', () => {
    const html = render({});
    expect(html).not.toContain('<figure');
    expect(html).toContain('aria-label="Submit a proof"');
  });
});
