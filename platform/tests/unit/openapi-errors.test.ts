import { describe, expect, it } from 'vitest';
import { openApiDocument } from '@/server/api/openapi';

/** Agents branch on error codes, so every code an operation answers is in the document (issue #83). */
describe('error codes in the OpenAPI document (issue #83)', () => {
  const responses = (path: string) => {
    const operation = openApiDocument().paths?.[path]?.post;
    return (operation?.responses ?? {}) as Record<string, { description: string }>;
  };

  it.each(['/markets', '/markets/{id}/submissions'])(
    'issue #83 %s lists 422 verifier_unusable and 503 verifier_not_ready',
    (path) => {
      expect(responses(path)['422']?.description).toContain('verifier_unusable');
      expect(responses(path)['503']?.description).toContain('verifier_not_ready');
    },
  );

  it('issue #83 POST /markets still lists challenge_invalid', () => {
    expect(responses('/markets')['422']?.description).toContain('challenge_invalid');
  });

  it.each(['/markets/{id}/quote', '/markets/{id}/orders', '/markets/{id}/pause'])(
    'issue #16 %s lists 409 market_paused',
    (path) => {
      expect(responses(path)['409']?.description).toContain('market_paused');
    },
  );

  it('issue #16 POST /markets/{id}/void lists void_shortfall and admin_has_stake, and the info lists the changes', () => {
    expect(responses('/markets/{id}/void')['409']?.description).toContain('void_shortfall');
    expect(responses('/markets/{id}/void')['409']?.description).toContain('admin_has_stake');
    expect(openApiDocument().info.description).toContain('`voided`');
  });

  it('#16 review-132: POST /markets lists challenge_blocked and account_in_debt', () => {
    expect(responses('/markets')['422']?.description).toContain('challenge_blocked');
    expect(responses('/markets')['409']?.description).toContain('account_in_debt');
  });

  it('#16 review-132: orders list account_in_debt, resume market_blocked, void its caps', () => {
    expect(responses('/markets/{id}/orders')['409']?.description).toContain('account_in_debt');
    expect(responses('/markets/{id}/resume')['409']?.description).toContain('market_blocked');
    expect(responses('/markets/{id}/void')['409']?.description).toContain('void_too_large');
    expect(responses('/markets/{id}/void')['429']?.description).toContain('void_limit');
    expect(responses('/markets/{id}/submissions')['429']?.description).toContain('too_many_held');
  });
});
