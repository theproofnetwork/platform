import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// Rendered outside Next: the form only needs a router to go to the submission with.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push() {}, refresh() {} }), usePathname: () => '/' }));
import { SubmitForm, SubmitLive, type SubmitInitial } from '@/app/problems/[slug]/submit/SubmitLive';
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
    sources: null,
    createdAt: '2026-10-01T09:00:00.000Z',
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
  copiedAt: '2026-10-01T09:00:00.000Z',
  bundleSha256: 'd'.repeat(64),
  filePath: 'Challenges/Collatz.lean',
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
  methods: {
    v: {
      repository: {
        source: 'repository',
        entrypoint: 'verify',
        fields: {},
        presentation: { label: 'A repository' },
        legacy: true,
      },
    },
  },
  challengeFields: {},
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
    expect(html).toContain(
      '<a class="text-ink hover:underline max-sm:py-2" href="/problems/100/source/Challenges/Collatz.lean#L12">→ view full source (40 lines)</a>',
    );
    expect(html).toContain('original source ↗');
    // Above the form.
    expect(html.indexOf('<figure')).toBeLessThan(html.indexOf('aria-label="Submit a proof"'));
  });

  it('I148: an extracted statement has no caption line (#158), and its link says GitHub has the original', () => {
    const html = render({ c: statement });
    expect(html).not.toContain('The statement checked');
    expect(html).toContain('title="The original on GitHub. It may have changed or been deleted since."');
    expect(html).not.toContain('a commit id can’t change');
  });

  it('I148: without a kept file, the page says the source isn’t stored, shows the names, and still the form', () => {
    const named = {
      ...market,
      challenge: {
        ...market.challenge,
        sourceUrl: `https://github.com/o/challenges/blob/${COMMIT}/Challenges/Collatz.lean`,
        locator: { ...market.challenge.locator, params: { lean_module: 'Challenges.Collatz', lean_name: 'collatz' } },
      },
    };
    const html = renderToStaticMarkup(
      createElement(SubmitLive, { initial: { ...initial({}), problem: { ...initial({}).problem, markets: [named] } } }),
    );
    expect(html).not.toContain('<figure');
    expect(html).toContain('The source of this challenge isn’t stored on qedmarket, so it can’t be shown here.');
    expect(html).toContain('>Challenges.Collatz<');
    expect(html).toContain('>collatz<');
    expect(html).toContain('original source ↗</a> on GitHub may have changed or been deleted since.');
    expect(html).toContain('aria-label="Submit a proof"');
  });

  it('I148: the submissions table links GitHub as the original, without a caption', () => {
    const submission = {
      id: '99999999-2222-3333-4444-555555555555',
      url: 'http://test.local/submissions/9',
      challengeId: 'c',
      verifierId: 'v',
      submitter: 'alice',
      locator: { git: { repoUrl: 'https://github.com/alice/proof', commit: 'f'.repeat(40) }, params: {} },
      snapshot: { commit: 'f'.repeat(40), sha256: '1'.repeat(64), bundleSha256: '2'.repeat(64) },
      sources: null,
      sourceUrl: null,
      status: 'rejected' as const,
      reason: null,
      message: null,
      evidenceUrl: null,
      createdAt: '2026-11-02T10:00:00.000Z',
      countsAt: '2026-11-02T10:00:00.000Z',
      decidedAt: '2026-11-02T10:05:00.000Z',
    };
    const html = renderToStaticMarkup(
      createElement(SubmitLive, {
        initial: { ...initial({ c: statement }), submissions: { items: [submission], nextCursor: null } },
      }),
    );
    expect(html).toContain('alice/proof@fffffff');
    // No caption explaining copies (#158): the "original source" link says it.
    expect(html).not.toContain('Each commit was copied by qedmarket');
    expect(html).toContain('aria-label="Submissions, newest first, times in UTC"');
    expect(html).toMatch(/<a href="https:\/\/github.com\/alice\/proof\/commit\/f{40}"[^>]*>original source ↗<\/a>/);
  });

  it('R158-utc: without the caption, the submissions table still says its times are in UTC', () => {
    const submission = {
      id: '99999999-2222-3333-4444-555555555555',
      url: 'http://test.local/submissions/9',
      challengeId: 'c',
      verifierId: 'v',
      submitter: 'alice',
      locator: { git: { repoUrl: 'https://github.com/alice/proof', commit: 'f'.repeat(40) }, params: {} },
      snapshot: null,
      sources: null,
      sourceUrl: null,
      status: 'queued' as const,
      reason: null,
      message: null,
      evidenceUrl: null,
      createdAt: '2026-11-02T10:00:00.000Z',
      countsAt: '2026-11-02T10:00:00.000Z',
      decidedAt: null,
    };
    const html = renderToStaticMarkup(
      createElement(SubmitLive, {
        initial: { ...initial({ c: statement }), submissions: { items: [submission], nextCursor: null } },
      }),
    );
    expect(html).not.toContain('<caption');
    // In the table's name for screen readers, and on hover, a tap or the keyboard on the time column's header.
    expect(html).toContain('aria-label="Submissions, newest first, times in UTC"');
    expect(html).toMatch(/<th[^>]*><button[^>]*>Submitted<\/button><\/th>/);
  });

  // The challenge's values as some verifier names them, which the form reads by their fields' formats.
  const formTarget = (params: Record<string, string>) => {
    const market = initial({}).problem.markets[0];
    return {
      challengeId: 'c',
      open: [{ ...market, challenge: { ...market.challenge, locator: { ...market.challenge.locator, params } } }],
      markets: [],
    } as never;
  };
  const leanChallenge = {
    module: { type: 'string', label: 'Module', format: 'lean_module' },
    theorem: { type: 'string', label: 'Theorem', format: 'lean_name' },
  } as never;
  const form = (props: { params: Record<string, string>; challengeFields: unknown; fields: unknown }) =>
    renderToStaticMarkup(
      createElement(SubmitForm, {
        problemId: 'p',
        target: formTarget(props.params),
        methods: {
          repository: {
            source: 'repository',
            entrypoint: 'verify',
            fields: props.fields as never,
            presentation: { label: 'A repository' },
            legacy: true,
          },
        },
        challengeFields: props.challengeFields as never,
        signedOut: false,
      }),
    );

  it('shows named methods and the selected workflow’s instructions and fields', () => {
    const html = renderToStaticMarkup(
      createElement(SubmitForm, {
        problemId: 'p',
        target: formTarget({}),
        signedOut: false,
        methods: {
          ordinary: {
            source: 'repository',
            entrypoint: 'check_ordinary',
            fields: {},
            presentation: { label: 'Ordinary repository' },
          },
          compiled: {
            source: 'upload',
            entrypoint: 'check_compiled',
            fields: {
              target: { type: 'string', label: 'Target name', format: 'text', maxLength: 80, optional: false },
            },
            presentation: {
              label: 'Compiled proof',
              instructions: 'Build the portable proof.',
              upload: { extensions: ['.proof'] },
            },
          },
        },
        kept: { repo: '', commit: '', method: 'compiled' },
      }),
    );
    expect(html).toContain('Ordinary repository');
    expect(html).toContain('Compiled proof');
    expect(html).toContain('Build the portable proof.');
    expect(html).toContain('accept=".proof"');
    expect(html).toContain('Target name');
    expect(html).not.toContain('name="repository"');
  });

  it('I158: the module field says which theorem the module must prove, and that it can’t be the challenge’s', () => {
    const html = form({
      params: { module: 'Challenges.Collatz', theorem: 'Challenges.Collatz.collatz' },
      challengeFields: leanChallenge,
      fields: { module: { type: 'string', label: 'Module', format: 'lean_module' } },
    });
    expect(html).toContain('The module in your repository that proves <bdi>Challenges.Collatz.collatz</bdi>');
    expect(html).toContain('It can&#x27;t be <bdi>Challenges.Collatz</bdi> or a module under it.');
  });

  it('R158-module: the explanation is chosen by the fields’ formats, not their names, and follows the verifier’s own', () => {
    // Another verifier's names: its challenge module and theorem are found by format.
    const html = form({
      params: { file: 'Ch.Main', decl: 'Ch.Main.goal', other: 'Not.This' },
      challengeFields: {
        other: { type: 'string', label: 'Other', format: 'text' },
        file: { type: 'string', label: 'File', format: 'lean_module' },
        decl: { type: 'string', label: 'Declaration', format: 'lean_name' },
      },
      fields: { entry: { type: 'string', label: 'Entry', format: 'lean_module', description: 'Its root module.' } },
    });
    expect(html).toContain(
      'Its root module. The module in your repository that proves <bdi>Ch.Main.goal</bdi>, under that exact name',
    );
    expect(html).toContain('It can&#x27;t be <bdi>Ch.Main</bdi> or a module under it.');
    expect(html).not.toContain('Not.This');

    // Same key names, but not Lean formats: the verifier's description stays alone.
    const text = form({
      params: { module: 'Challenges.Collatz', theorem: 'collatz' },
      challengeFields: {
        module: { type: 'string', label: 'Module', format: 'text' },
        theorem: { type: 'string', label: 'Theorem', format: 'text' },
      },
      fields: { module: { type: 'string', label: 'Module', format: 'text', description: 'Their own words.' } },
    });
    expect(text).toContain('Their own words.');
    expect(text).not.toContain('The module in your repository');
  });

  it('R158-bidi: a theorem value with bidirectional controls can’t reorder the explanation around it', () => {
    const html = form({
      params: { module: 'Challenges.Collatz', theorem: 'collatz\u202Eevil' },
      challengeFields: leanChallenge,
      fields: { module: { type: 'string', label: 'Module', format: 'lean_module' } },
    });
    expect(html).toContain('proves <bdi>collatz\u202Eevil</bdi>, under that exact name');
  });
});
