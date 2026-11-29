import { describe, expect, it } from 'vitest';
import type { MarketJson, PositionJson } from '@/components/market-types';
import type { Fields } from '@/lib/contract/parameters';
import { submissionPath, submitPath } from '@/lib/paths';
import {
  buildLocator,
  countsFor,
  pollEvery,
  splitRepoLink,
  SUBMIT_MESSAGES,
  targets,
  verifierNotice,
  yesPayout,
} from '@/lib/submissions';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-27T12:00:00Z');
const at = (days: number) => new Date(NOW + days * DAY).toISOString();
const SHA = 'ab'.repeat(20);

function market(id: string, dueDays: number, extra: Partial<MarketJson> = {}, challenge = 'c1', verifier = 'v1') {
  return {
    id,
    label: `m${id}`,
    status: 'open',
    dueAt: at(dueDays),
    collateralMicro: '100000000',
    challenge: { id: challenge },
    verifier: { id: verifier },
    outcomes: [],
    ...extra,
  } as unknown as MarketJson;
}

const position = (marketId: string, outcome: 'yes' | 'no', sharesMicro: string) =>
  ({ marketId, outcome, sharesMicro }) as PositionJson;

describe('proof submissions (issue #68)', () => {
  it('I68-AC1: the submit page and each submission have their own paths', () => {
    expect(submitPath({ number: 7, slug: 'x' })).toBe('/problems/7/submit');
    expect(submissionPath('abc')).toBe('/submissions/abc');
  });

  it('I68-AC1: a commit link fills the commit; a typed commit wins', () => {
    expect(splitRepoLink(` https://github.com/o/r/commit/${SHA.toUpperCase()} `)).toEqual({
      repoUrl: 'https://github.com/o/r',
      commit: SHA,
    });
    expect(splitRepoLink(`https://github.com/o/r/tree/${SHA}/Proofs`)).toEqual({
      repoUrl: 'https://github.com/o/r',
      commit: SHA,
    });
    expect(splitRepoLink('https://github.com/o/r.git/')).toEqual({ repoUrl: 'https://github.com/o/r', commit: null });
    expect(splitRepoLink('git@github.com:o/r')).toEqual({ repoUrl: 'git@github.com:o/r', commit: null });

    const fields: Fields = {
      module: { type: 'string', label: 'Module', format: 'lean_module', maxLength: 200, optional: false },
    };
    expect(buildLocator(`https://github.com/o/r/commit/${SHA}`, '', fields, { module: ' Proofs.Main ' })).toEqual({
      locator: { git: { repoUrl: 'https://github.com/o/r', commit: SHA }, params: { module: 'Proofs.Main' } },
    });
    const other = 'cd'.repeat(20);
    expect(buildLocator(`https://github.com/o/r/commit/${SHA}`, other, fields, { module: 'M' })).toMatchObject({
      locator: { git: { commit: other } },
    });
  });

  it('I68-AC1: the form says what is missing before anything is sent', () => {
    const fields: Fields = {
      module: { type: 'string', label: 'Module', format: 'lean_module', maxLength: 200, optional: false },
      depth: { type: 'integer', label: 'Depth', optional: true },
      fast: { type: 'boolean', label: 'Fast', optional: false },
      tags: { type: 'choices', label: 'Tags', options: ['a', 'b'], optional: true },
    };
    expect(buildLocator('', SHA, fields, {})).toEqual({ problem: 'Enter the repository’s URL.' });
    expect(buildLocator('https://github.com/o/r', 'abc', fields, {})).toEqual({
      problem: 'Enter the commit’s full 40-character hash.',
    });
    expect(buildLocator('https://github.com/o/r', SHA, fields, {})).toEqual({ problem: 'Enter the Module.' });
    expect(buildLocator('https://github.com/o/r', SHA, fields, { module: 'M', depth: '1.5' })).toEqual({
      problem: 'Depth must be a whole number.',
    });
    expect(buildLocator('https://github.com/o/r', SHA, fields, { module: 'M', depth: '3', tags: ['b'] })).toEqual({
      locator: {
        git: { repoUrl: 'https://github.com/o/r', commit: SHA },
        params: { module: 'M', depth: 3, fast: false, tags: ['b'] },
      },
    });
  });

  it('I68-AC4: a pass pays the viewer one unit per YES share in the markets it resolves, and nothing else', () => {
    const open = [market('a', 10), market('b', 100)];
    const positions = [
      position('a', 'yes', '2500000'),
      position('b', 'yes', '1000000'),
      position('b', 'no', '9000000'),
      position('z', 'yes', '7000000'),
    ];
    expect(yesPayout(positions, open)).toBe(3_500_000n);
    expect(yesPayout(positions, [open[1]])).toBe(1_000_000n);
    expect(yesPayout([], open)).toBe(0n);
  });

  it('I68-AC6: a submission counts for the markets on its pair due at or after it was made', () => {
    const markets = [market('a', -5), market('b', 0), market('c', 30), market('d', 30, {}, 'c2')];
    const counted = countsFor({ challengeId: 'c1', verifierId: 'v1', createdAt: at(0) }, markets);
    expect(counted.map((m) => m.id)).toEqual(['b', 'c']);
  });

  it('I68-AC6: proofs go to the open markets of each pair, the soonest first', () => {
    const markets = [
      market('a', -1),
      market('b', 10),
      market('r', 20, { status: 'resolved' }),
      market('x', 15, {}, 'c2'),
      market('c', 40),
    ];
    const t = targets(markets, NOW);
    expect(t.map((x) => [x.challengeId, x.open.map((m) => m.id), x.markets.length])).toEqual([
      ['c1', ['b', 'c'], 4],
      ['c2', ['x'], 1],
    ]);
  });
});

describe('the submit page when the verifier can’t run (issue #82)', () => {
  it('issue #82 shows no notice while the verifier is ready', () => {
    expect(verifierNotice({ state: 'ready', reason: null })).toBeNull();
    expect(verifierNotice(undefined)).toBeNull();
  });

  it('issue #82 says why a failed or blocked verifier takes no submissions', () => {
    expect(verifierNotice({ state: 'failed', reason: 'lean: image_not_found' })).toMatch(
      /can’t run right now \(lean: image_not_found\)\. It takes no submissions/,
    );
    expect(verifierNotice({ state: 'blocked', reason: 'dishonest' })).toMatch(/blocked .*\(dishonest\)/);
    expect(verifierNotice({ state: 'preparing', reason: null })).toMatch(/being prepared/);
  });

  it('issue #82 explains both refusals of POST /markets/{id}/submissions', () => {
    expect(SUBMIT_MESSAGES.verifier_unusable).toBeDefined();
    expect(SUBMIT_MESSAGES.verifier_not_ready).toBeDefined();
  });
});

describe('how often the submit page reloads its list (issue #144)', () => {
  const open = { status: 'open' } as const;
  const resolved = { status: 'resolved' } as const;
  it('issue #144 polls often while a listed submission waits for a verdict', () => {
    expect(pollEvery(['passed', 'queued'], [resolved])).toBe(10_000);
    expect(pollEvery(['snapshotting'], [open])).toBe(10_000);
  });
  it('issue #144 polls slowly while a market is unresolved, also with nothing pending in sight', () => {
    expect(pollEvery([], [open])).toBe(60_000);
    expect(pollEvery(['passed'], [resolved, { status: 'closed' }])).toBe(60_000);
  });
  it('issue #144 stops once every market is resolved and nothing listed waits', () => {
    expect(pollEvery(['passed', 'rejected'], [resolved])).toBeNull();
  });
});
