import { describe, expect, it } from 'vitest';
import { isReservedVerifierSlug, verifierNameProblem } from '@/lib/names';
import { THIRD_PARTY_VERIFIER } from '../../scripts/seed-third-party';

describe('#78: the seed’s made-up third-party verifier', () => {
  it('has nothing to do with Lean in its name, slug, repository or image', () => {
    for (const text of Object.values(THIRD_PARTY_VERIFIER)) expect(text.toLowerCase()).not.toContain('lean');
  });

  it('is registrable by anyone: an allowed name, an unreserved slug', () => {
    expect(verifierNameProblem(THIRD_PARTY_VERIFIER.name)).toBeNull();
    expect(isReservedVerifierSlug(THIRD_PARTY_VERIFIER.slug)).toBe(false);
  });
});
