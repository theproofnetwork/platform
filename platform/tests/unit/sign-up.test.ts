import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { agentCodeMail, confirmationMail } from '@/lib/auth-mails';
import { mailLinkUrl } from '@/lib/links';
import { handleFrom } from '@/server/accounts';
import { institutionForEmail } from '@/server/institution-domains';

describe('institution allowlist', () => {
  it('F-001-AC2 matches a listed domain and its subdomains, case-insensitively', () => {
    expect(institutionForEmail('ada@ethz.ch')).toEqual({ domain: 'ethz.ch', name: 'ETH Zurich' });
    expect(institutionForEmail('ada@inf.ETHZ.ch')).toEqual({ domain: 'ethz.ch', name: 'ETH Zurich' });
    expect(institutionForEmail('ada@example.org.')).toEqual({ domain: 'example.org', name: 'Example University' });
  });

  it('uses the same ROR identity for a university and its student mail domain', () => {
    expect(institutionForEmail('ada@stu.pku.edu.cn')).toEqual({ domain: 'stu.pku.edu.cn', name: 'Peking University' });
    expect(institutionForEmail('ada@pku.edu.cn')?.name).toBe('Peking University');
    expect(institutionForEmail('ada@ifu.ethz.ch')?.name).toBe('Institute of Environmental Engineering');
    expect(institutionForEmail('ada@inf.ethz.ch')?.name).toBe('ETH Zurich');
    expect(institutionForEmail('ada@lab.eth-its.ethz.ch')).toEqual({
      domain: 'ethz.ch',
      name: 'ETH Institute for Theoretical Studies',
    });
  });

  it('uses a legacy override without borrowing identities from a different snapshot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'institution-snapshot-'));
    const path = join(dir, 'domains.json');
    try {
      writeFileSync(path, JSON.stringify({ domains: { 'stu.pku.edu.cn': 'Local Test Label' } }));
      vi.stubEnv('INSTITUTION_DOMAINS_PATH', path);
      expect(institutionForEmail('ada@stu.pku.edu.cn')?.name).toBe('Local Test Label');
      expect(institutionForEmail('ada@pku.edu.cn')).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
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
