import { describe, expect, it } from 'vitest';
import { agentCodeMail, confirmationMail } from '@/lib/auth-mails';
import { mailLinkUrl } from '@/lib/links';
import { handleFrom } from '@/server/accounts';
import { institutionForEmail, institutionLogoDomainForEmail } from '@/server/institution-domains';

describe('institution allowlist', () => {
  it('F-001-AC2 matches a listed domain and its subdomains, case-insensitively', () => {
    expect(institutionForEmail('ada@ethz.ch')).toEqual({ domain: 'ethz.ch', name: 'ETH Zurich' });
    expect(institutionForEmail('ada@inf.ETHZ.ch')).toEqual({ domain: 'ethz.ch', name: 'ETH Zurich' });
    expect(institutionForEmail('ada@example.org.')).toEqual({ domain: 'example.org', name: 'Example University' });
  });

  it('uses a matching parent for logo discovery while keeping the most specific sign-up match', () => {
    expect(institutionForEmail('ada@student.ethz.ch')?.domain).toBe('student.ethz.ch');
    expect(institutionLogoDomainForEmail('ada@student.ethz.ch')).toBe('ethz.ch');
    expect(institutionLogoDomainForEmail('ada@institute.ethz.ch')).toBe('institute.ethz.ch');
    expect(institutionLogoDomainForEmail('ada@students.uni.edu.cn')).toBe('uni.edu.cn');
    expect(institutionLogoDomainForEmail('ada@unlisted.edu.cn')).toBeNull();
  });

  it('F-001-AC17 refuses unlisted domains, lookalikes and a bare TLD even if it is listed', () => {
    expect(institutionForEmail('ada@gmail.com')).toBeNull();
    expect(institutionForEmail('ada@notethz.ch')).toBeNull();
    expect(institutionForEmail('ada@ethz.ch.evil.com')).toBeNull();
    expect(institutionForEmail('ada@oxford.uk')).toBeNull();
    expect(institutionForEmail('not-an-email')).toBeNull();
  });

  it('F-001-AC12 refuses a +tag on a listed domain: one inbox, one account', () => {
    expect(institutionForEmail('ada+x@ethz.ch')).toBeNull();
  });
});

describe('handleFrom', () => {
  it('F-001-AC13 slugs a name, else falls back, and never reads the email', () => {
    expect(handleFrom('Ada Lovelace')).toBe('ada-lovelace');
    expect(handleFrom('Émile Borel')).toBe('emile-borel');
    expect(handleFrom('李')).toBe('trader');
    expect(handleFrom('')).toBe('trader');
    expect(handleFrom(null)).toBe('trader');
    expect(handleFrom('House')).toBe('house-trader');
    expect(handleFrom('x'.repeat(50))).toHaveLength(30);
  });
});

describe('mailed links', () => {
  it('F-001-AC24 land on our page, never on the Better Auth URL a mail scanner would spend', () => {
    const url = mailLinkUrl('https://proofexchange.org/api/auth/verify-email?token=t&callbackURL=%2Fverify-email');
    expect(url).toBe('https://proofexchange.org/sign-in/link?token=t&callbackURL=%2Fverify-email&to=confirm');
    expect(mailLinkUrl('https://proofexchange.org/api/auth/magic-link/verify?token=t')).toContain('to=magic-link');
    expect(() => mailLinkUrl('https://proofexchange.org/elsewhere')).toThrow();
  });

  it('put the code in the subject and the text', () => {
    const mail = confirmationMail('123456', 'https://proofexchange.org/sign-in/link?token=t&to=confirm');
    expect(mail.subject).toBe('123456 is your qedmarket confirmation code');
    expect(mail.text).toContain('123456');
    expect(agentCodeMail('654321', 'https://proofexchange.org', { newAccount: true }).text).toContain('654321');
  });
});
