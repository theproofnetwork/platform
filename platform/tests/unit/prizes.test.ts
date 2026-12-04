import { describe, expect, it } from 'vitest';
import { prizeFor, problemPrize } from '@/lib/prizes';

const ours = { repoUrl: 'https://github.com/theproofnetwork/open-problems', commit: 'a'.repeat(40) };
const at = (theorem: string, git: { repoUrl: string; commit: string } | null = ours) => ({ git, params: { theorem } });

describe('prizeFor', () => {
  it('finds a Clay prize by its theorem', () => {
    expect(prizeFor(at('ComplexityTheory.P_ne_NP'))).toMatchObject({
      problem: 'P vs NP',
      amount: '$1,000,000',
      relation: 'statement',
    });
  });

  it('marks a stronger statement as implying the problem', () => {
    expect(prizeFor(at('ERH.extended_riemann_hypothesis'))?.relation).toBe('implies');
  });

  it('finds an Erdős prize, and tells the problem from its parts and variants', () => {
    expect(prizeFor(at('Erdos142.erdos_142'))).toMatchObject({
      problem: 'Erdős Problem 142',
      amount: '$10,000',
      url: 'https://www.erdosproblems.com/142',
      relation: 'statement',
    });
    expect(prizeFor(at('Erdos142.erdos_142.variants.lower'))?.relation).toBe('variant');
    expect(prizeFor(at('Erdos713.erdos_713.parts.i'))?.relation).toBe('variant');
    expect(prizeFor(at('Erdos18.erdos_18a'))?.relation).toBe('variant');
  });

  it('has none for an Erdős problem without an open prize, or a mismatched name', () => {
    expect(prizeFor(at('Erdos242.erdos_242'))).toBeNull();
    expect(prizeFor(at('Erdos142.erdos_143'))).toBeNull();
  });

  it('lends no prize to a statement outside our repositories', () => {
    expect(
      prizeFor(at('Erdos142.erdos_142', { repoUrl: 'https://github.com/someone/fake', commit: ours.commit })),
    ).toBeNull();
    expect(prizeFor(at('ComplexityTheory.P_ne_NP', null))).toBeNull();
    expect(
      prizeFor(
        at('ComplexityTheory.P_ne_NP', { repoUrl: 'https://github.com/theproofnetwork-evil/x', commit: ours.commit }),
      ),
    ).toBeNull();
  });
});

describe('problemPrize', () => {
  it('prefers a challenge that is the problem over a variant of it', () => {
    const prize = problemPrize([
      { locator: at('Erdos30.erdos_30.variants.O_one') },
      { locator: at('Erdos30.erdos_30') },
    ]);
    expect(prize?.relation).toBe('statement');
  });

  it('is null when no challenge carries one', () => {
    expect(problemPrize([{ locator: at('Challenges.ABC.abc') }])).toBeNull();
  });
});
