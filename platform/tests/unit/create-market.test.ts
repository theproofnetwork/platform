import { describe, expect, it } from 'vitest';
import { Parameters, type Fields } from '@/lib/contract/parameters';
import {
  buildAnotherMarket,
  buildNewMarket,
  CREATE_MESSAGES,
  defaultDue,
  defaultVerifierIndex,
  dueFromLocal,
  dueIsTaken,
  freeDefaultDue,
  marketSource,
  pathOf,
  presetDue,
  suggestedMarketTitle,
  type CreateVerifier,
} from '@/lib/create-market';
import { NAV_LINKS } from '@/lib/nav';
import { pendingMarketPath } from '@/lib/paths';

/** Issue #72: the Create tab, and the request its form makes for `POST /markets`. */

const NOW = new Date('2026-11-27T12:00:00Z');
const SHA = 'ab'.repeat(20);
const FIELDS: Fields = Parameters.parse({
  challenge: {
    fields: {
      module: { type: 'string', label: 'Module', format: 'lean_module' },
      theorem: { type: 'string', label: 'Theorem', format: 'lean_name' },
    },
  },
}).challenge.fields;
const lean: CreateVerifier = {
  id: 'v1',
  slug: 'lean',
  name: 'Lean',
  description: null,
  source: 'required',
  fields: FIELDS,
  checks: true,
  state: 'ready',
  card: {
    slug: 'lean',
    name: 'Lean',
    repoUrl: 'https://github.com/x/y',
    commit: SHA,
    folder: 'verifiers/lean',
    official: true,
    versions: {},
  },
};
const form = {
  title: '  Twin primes  ',
  description: '',
  verifier: lean,
  repo: `https://github.com/me/stmts/commit/${SHA}`,
  commit: '',
  inputs: { module: 'Stmts', theorem: 'Stmts.twin' },
};
const due = '2030-01-31T23:59';

describe('the Create tab (issue #72)', () => {
  it('I72-AC8: the navbar has a tab for everyone to /create ("Open" since #77)', () => {
    expect(NAV_LINKS.map((l) => [l.label, l.href])).toContainEqual(['Open', '/create']);
    expect(pendingMarketPath('x')).toBe('/create/x');
  });

  it('I72-AC9: a new statement becomes a newChallenge with its locator, verifier and due date', () => {
    const built = buildNewMarket(form, due, '', NOW);
    expect(built).toEqual({
      body: {
        newChallenge: {
          title: 'Twin primes',
          locator: { git: { repoUrl: 'https://github.com/me/stmts', commit: SHA }, params: form.inputs },
        },
        verifier: 'lean',
        dueAt: new Date(due).toISOString(),
      },
    });
    const described = buildNewMarket({ ...form, description: ' Why. ' }, due, 'twin-2030', NOW);
    expect(described).toMatchObject({ body: { newChallenge: { description: 'Why.' }, slug: 'twin-2030' } });
    // A verifier that takes no repository gets only its fields.
    const none = buildNewMarket({ ...form, repo: '', verifier: { ...lean, source: 'none' } }, due, '', NOW);
    expect(none).toMatchObject({ body: { newChallenge: { locator: { params: form.inputs } } } });
    expect('body' in none && none.body.newChallenge!.locator.git).toBeUndefined();
  });

  it('I72-AC9: what is missing or wrong is said before anything is sent', () => {
    expect(buildNewMarket({ ...form, title: ' ' }, due, '', NOW)).toEqual({ problem: 'Give the statement a title.' });
    expect(buildNewMarket({ ...form, repo: '' }, due, '', NOW)).toHaveProperty('problem');
    expect(buildNewMarket({ ...form, repo: 'https://github.com/me/stmts' }, due, '', NOW)).toHaveProperty('problem');
    expect(buildNewMarket({ ...form, inputs: { module: 'Stmts' } }, due, '', NOW)).toEqual({
      problem: 'Enter the Theorem.',
    });
    expect(buildNewMarket(form, '2020-01-01T00:00', '', NOW)).toEqual({
      problem: 'The due date must be in the future.',
    });
    expect(buildNewMarket(form, '', '', NOW)).toEqual({ problem: 'Enter the due date and time.' });
    expect(buildNewMarket(form, due, 'Not A Slug', NOW)).toHaveProperty('problem');
  });

  it('I72-AC10: another market on a problem’s statement sends only the challenge, the problem and a due date', () => {
    expect(buildAnotherMarket({ challengeId: 'c1', problemId: 'p1' }, due, '', NOW)).toEqual({
      body: { challenge: 'c1', problem: 'p1', dueAt: new Date(due).toISOString() },
    });
    expect(buildAnotherMarket({ challengeId: 'c1', problemId: 'p1' }, '2026-11-27T11:00', '', NOW)).toHaveProperty(
      'problem',
    );
  });

  it('reads due dates in the browser’s time zone, a year ahead by default', () => {
    expect(dueFromLocal('2030-01-31T23:59', NOW)).toEqual({ dueAt: new Date('2030-01-31T23:59').toISOString() });
    const d = new Date(defaultDue(NOW));
    expect(d.getFullYear()).toBe(NOW.getFullYear() + 1);
    expect([d.getHours(), d.getMinutes()]).toEqual([23, 59]);
    expect(pathOf('http://test.local/problems/100?market=a')).toBe('/problems/100?market=a');
  });
});

describe('market creation defaults (issue #155)', () => {
  it('I155-AC1: a pinned Lean file supplies the exact repository, commit and module', () => {
    const url = ` https://github.com/me/stmts/blob/${SHA.toUpperCase()}/Stmts/TwinPrimes.lean#L4 `;
    const source = marketSource(url);
    expect(source).toEqual({ repoUrl: 'https://github.com/me/stmts', commit: SHA, module: 'Stmts.TwinPrimes' });
    const inputs = { module: source.module!, theorem: 'Stmts.TwinPrimes.infinite' };
    expect(buildNewMarket({ ...form, repo: url, inputs }, due, '', NOW)).toMatchObject({
      body: { newChallenge: { locator: { git: { repoUrl: source.repoUrl, commit: SHA }, params: inputs } } },
    });
    expect(marketSource(`https://github.com/me/stmts/blob/main/Stmts/TwinPrimes.lean`).commit).toBeNull();
    expect(marketSource(`https://other.example/me/stmts/blob/${SHA}/Stmts/TwinPrimes.lean`).module).toBeNull();
    expect(marketSource(`https://github.com/me/stmts/blob/${SHA}/bad-dir/Statements.lean`).module).toBeNull();
    expect(marketSource(`https://github.com/me/stmts/commit/${SHA}`).commit).toBe(SHA);
  });

  it('I155-AC2: titles use the entered theorem name and deadlines retain the local end of day', () => {
    expect(suggestedMarketTitle('Nat.infinitelyMany_twin_primes')).toBe('Infinitely Many twin primes');
    expect(suggestedMarketTitle('')).toBe('');
    expect(suggestedMarketTitle('not a theorem name')).toBe('');
    const local = new Date(2026, 11, 1, 12);
    expect(presetDue(30, local)).toBe('2026-12-31T23:59');
    expect(presetDue(90, local)).toBe('2027-03-01T23:59');
    expect(presetDue('year', local)).toBe(defaultDue(local));
  });

  it('I155-AC3: prefers the first ready verifier and handles a preparing-only list', () => {
    expect(defaultVerifierIndex([{ state: 'preparing' }, { state: 'ready' }, { state: 'ready' }])).toBe(1);
    expect(defaultVerifierIndex([{ state: 'preparing' }])).toBe(0);
  });
});

describe('the create flow, reviewed (issue #388)', () => {
  const at = (local: string) => new Date(local).toISOString();

  it('F-388: another market’s default due date is a year out, on a day the statement has no market', () => {
    const now = new Date(2026, 11, 1, 12);
    expect(freeDefaultDue([], now)).toBe(defaultDue(now));
    // Someone else added the default the same day (any time of that day): it moves on by 30 days.
    expect(freeDefaultDue([at('2027-12-01T23:59')], now)).toBe('2027-12-31T23:59');
    expect(freeDefaultDue([at('2027-12-01T08:00')], now)).toBe('2027-12-31T23:59');
    // Both taken: on again. Other days are left alone.
    expect(freeDefaultDue([at('2027-12-01T23:59'), at('2027-12-31T23:59')], now)).toBe('2028-01-30T23:59');
    expect(freeDefaultDue([at('2027-12-02T23:59'), at('2030-01-01T00:00')], now)).toBe(defaultDue(now));
  });

  it('F-388: a due date a market already has is said before sending, only for exactly that time', () => {
    const dues = [at('2027-12-01T23:59'), at('2029-06-01T12:00')];
    expect(dueIsTaken('2027-12-01T23:59', dues)).toBe(true);
    expect(dueIsTaken('2027-12-01T23:58', dues)).toBe(false);
    expect(dueIsTaken('', dues)).toBe(false);
    expect(dueIsTaken('2027-12-01T23:59', [])).toBe(false);
  });

  it('F-388: the refusals say what to change', () => {
    expect(CREATE_MESSAGES.market_exists).toContain('Pick another due date.');
    expect(CREATE_MESSAGES.invalid_due_date).toContain('Pick a later one.');
    expect(CREATE_MESSAGES.insufficient_balance).toContain('Lower it with the slider');
    expect(CREATE_MESSAGES.unauthorized).toContain('Sign in again');
  });
});
