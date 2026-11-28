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
});
