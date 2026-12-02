import { describe, expect, it } from 'vitest';
import { CONTACT_EMAIL } from '@/lib/contact';
import { LINK_USED, linkErrorMessage } from '@/lib/link-errors';

describe('linkErrorMessage', () => {
  it("explains Better Auth's codes and a used link", () => {
    expect(linkErrorMessage('TOKEN_EXPIRED')).toContain('expired');
    expect(linkErrorMessage('INVALID_TOKEN')).toContain('no longer works');
    expect(linkErrorMessage(LINK_USED)).toContain('already used');
  });

  it('I306-AC1 points a refused address at applying for access', () => {
    expect(linkErrorMessage('EMAIL_DOMAIN_NOT_ALLOWED')).toContain(CONTACT_EMAIL);
  });

  it('is null without an error, and never echoes an unknown code', () => {
    expect(linkErrorMessage(undefined)).toBeNull();
    expect(linkErrorMessage('')).toBeNull();
    expect(linkErrorMessage('<script>')).not.toContain('<script>');
  });
});
