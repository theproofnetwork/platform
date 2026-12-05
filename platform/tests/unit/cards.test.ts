import { describe, expect, it } from 'vitest';
import {
  cardKind,
  cardVerifier,
  challengeForecasts,
  hasMultipleVerifiers,
  pointsAbs,
  pointsLabel,
  priceChange,
  shiftLabel,
  shiftTone,
  totalVolumeMicro,
  verifierShortName,
  type CardJson,
  type CardMarket,
} from '@/lib/cards';
import { expectedShiftDays } from '@/lib/forecast';
import { HYPERBOLIC_TYPE, registerHyperbolicMaker } from '../helpers/hyperbolic-maker';

const DAY = 86_400_000;
const NOW = Date.parse('2027-01-01T00:00:00Z');

function market(
  id: string,
  days: number,
  yes: number,
  yesDayAgo: number | null,
  status: CardMarket['status'] = 'open',
  b = 144_269_504,
  maker = 'lmsr',
): CardMarket {
  return {
    id,
    slug: id,
    label: id,
    dueAt: new Date(NOW + days * DAY).toISOString(),
    status,
    resolvedOutcome: null,
    yes,
    maker,
    b,
    yesDayAgo,
    volumeMicro: '1000000',
    history: [],
  };
}

function card(markets: CardMarket[]): CardJson {
  return {
    problem: { id: 'p', number: 100, slug: 'p', title: 'P' },
    verifier: {
      slug: 'lean',
      name: 'Lean 4 + Mathlib (leanvfy)',
      repoUrl: '',
      commit: 'abc',
      folder: 'verifiers/lean',
      official: false,
      versions: {},
    },
    markets,
    focus: markets[0].id,
    now: new Date(NOW).toISOString(),
  };
}

describe('market card verifier labels', () => {
  const lean = card([market('m', 10, 0.5, null)]).verifier;

  it('hides labels for an empty list or a list of releases from one verifier', () => {
    expect(hasMultipleVerifiers([])).toBe(false);
    expect(hasMultipleVerifiers([lean])).toBe(false);
    const laterRelease = { ...lean, commit: 'def', slug: 'lean-next', name: 'Lean Next' };
    expect(hasMultipleVerifiers([lean, laterRelease])).toBe(false);
  });

  it('shows labels for different verifier repositories or folders', () => {
    expect(hasMultipleVerifiers([lean, { ...lean, repoUrl: 'https://github.com/example/proofs' }])).toBe(true);
    expect(hasMultipleVerifiers([lean, { ...lean, folder: 'verifiers/certificate' }])).toBe(true);
  });
});

describe('I77-AC5: the market and challenge cards', () => {
  it('a problem with two or more open markets gets a challenge card; one with a single open market, a market card', () => {
    expect(cardKind(card([market('a', 10, 0.2, 0.2), market('b', 20, 0.5, 0.5)]))).toBe('challenge');
    expect(cardKind(card([market('a', 10, 0.2, 0.2), market('b', -1, 0.5, 0.5, 'resolved')]))).toBe('market');
  });

  it('the challenge card’s change is how far 𝔼 moved in a day, later positive', () => {
    // A day ago all the mass sat before day 10; now more of it sits after: 𝔼 moved later.
    const c = card([market('a', 10, 0.2, 0.6), market('b', 20, 0.6, 0.6)]);
    const { now, dayAgo } = challengeForecasts(c);
    expect(now!.expected! / DAY - NOW / DAY).toBeCloseTo((0.2 * 5 + 0.4 * 15) / 0.6, 6);
    expect(expectedShiftDays(now, dayAgo)!).toBeGreaterThan(0);
  });

  it('F-386: the forecast weighs a market by its b: a deeper market’s price counts for more in a dip', () => {
    const dip = (b1: number, b2: number) =>
      card([market('a', 10, 0.6, 0.6, 'open', b1), market('b', 20, 0.4, 0.4, 'open', b2)]);
    expect(challengeForecasts(dip(100, 100)).now!.curve.map((p) => p.price)).toEqual([0.5, 0.5]);
    // Three times the collateral, three times the weight: (3 · 0.6 + 0.4) / 4.
    expect(challengeForecasts(dip(300, 100)).now!.curve[0].price).toBeCloseTo(0.55, 12);
    expect(challengeForecasts(dip(100, 300)).dayAgo!.curve[0].price).toBeCloseTo(0.45, 12);
  });

  it('F-408: the weight of a price is what its maker says, so a second maker’s size is not read as an LMSR b', () => {
    const remove = registerHyperbolicMaker();
    try {
      // The same 60% / 40% dip: an LMSR market with b = 100 and a hyperbolic one with s = 400. By the raw sizes the pool
      // would sit at 44%; the hyperbolic weight is √s = 20, so the LMSR price carries it (100 · 0.6 + 20 · 0.4) / 120.
      const dip = card([
        market('a', 10, 0.6, 0.6, 'open', 100),
        market('b', 20, 0.4, 0.4, 'open', 400, HYPERBOLIC_TYPE),
      ]);
      expect(challengeForecasts(dip).now!.curve[0].price).toBeCloseTo((100 * 0.6 + 20 * 0.4) / 120, 12);
      // A type this page does not know weighs one, as every market did before there was a weight.
      const unknown = card([market('a', 10, 0.6, 0.6, 'open', 100), market('b', 20, 0.4, 0.4, 'open', 400, 'later')]);
      expect(challengeForecasts(unknown).now!.curve[0].price).toBeCloseTo((100 * 0.6 + 1 * 0.4) / 101, 12);
    } finally {
      remove();
    }
  });

  it('𝔼 moving shows as signed days, with no arrow', () => {
    expect(shiftLabel(5)).toBe('+5d');
    expect(shiftLabel(-3)).toBe('−3d');
    expect(shiftLabel(0)).toBe('±0d');
  });

  it('a price move shows as signed points, like a ticker', () => {
    expect(pointsLabel(0.03)).toBe('+3');
    expect(pointsLabel(-0.015)).toBe('−1.5');
    expect(pointsLabel(0.005)).toBe('+0.5');
    expect(pointsAbs(-0.0349)).toBe('3.5');
  });

  it('𝔼 moving later is red, earlier green, no change grey', () => {
    expect(shiftTone(5)).toBe('later');
    expect(shiftTone(-3)).toBe('earlier');
    expect(shiftTone(0)).toBe('same');
  });

  it('the market card shows a price change of half a point or more, and none for a market never traded', () => {
    expect(priceChange(market('a', 1, 0.7, 0.6))).toBeCloseTo(0.1, 12);
    expect(priceChange(market('a', 1, 0.7, 0.698))).toBeNull();
    expect(priceChange(market('a', 1, 0.7, null))).toBeNull();
  });

  it('the volume is every market’s together; the verifier is named short, with the official one marked', () => {
    expect(totalVolumeMicro(card([market('a', 1, 0.5, 0.5), market('b', 2, 0.5, 0.5)]))).toBe(2_000_000n);
    expect(verifierShortName('Lean 4 + Mathlib (leanvfy)')).toBe('Lean 4');
    const v = {
      slug: 'v',
      name: 'V',
      versions: {},
      locator: { git: { repoUrl: 'https://x', commit: 'c' }, folder: 'f' },
    };
    // Official is the platform's say-so (`verifiers.official`), not where the verifier comes from.
    expect(cardVerifier({ ...v, official: true }).official).toBe(true);
    expect(cardVerifier({ ...v, official: false }).official).toBe(false);
  });
});

describe('I79: the card shows the versions an official verifier declared', () => {
  const v = {
    slug: 'v',
    name: 'V',
    official: true,
    locator: { git: { repoUrl: 'https://x', commit: 'c' }, folder: 'verifiers/lean-v2' },
  };

  it('takes them from what it declared, and nothing from its folder', () => {
    expect(cardVerifier({ ...v, versions: { lean: 'v4.34.0-rc2' } }).versions).toEqual({ lean: 'v4.34.0-rc2' });
    // No more version made up from where the verifier lives.
    expect(cardVerifier({ ...v, versions: {} }).versions).toEqual({});
  });

  it('#95 review: a third party’s card shows no versions, so it can’t look like the official one', () => {
    expect(cardVerifier({ ...v, official: false, versions: { lean: 'v4.34.0-rc2' } }).versions).toEqual({});
  });

  it('drops anything that isn’t a plain version string', () => {
    const shown = cardVerifier({
      ...v,
      versions: { lean: '<script>alert(1)</script>', coq: 'a b', ok: '8.19.1', 'Bad Key': '1', x: 'latest' },
    }).versions;
    expect(shown).toEqual({ ok: '8.19.1' });
  });
});
