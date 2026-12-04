import { describe, expect, it } from 'vitest';
import { chooseInstitutionDomain, isGenericDomain, registrableDomain } from '@/lib/institution-domain';

/** Which website an institution's icon comes from: the domain its accounts' confirmed addresses share. */

const at = (accountId: string, email: string) => ({ accountId, email });

describe('the registrable domain of a host', () => {
  it('I-icon-1: a subdomain gives its institution’s domain: ox.ac.uk and cs.ox.ac.uk are both ox.ac.uk', () => {
    expect(registrableDomain('ox.ac.uk')).toBe('ox.ac.uk');
    expect(registrableDomain('cs.ox.ac.uk')).toBe('ox.ac.uk');
    expect(registrableDomain('inf.ethz.ch')).toBe('ethz.ch');
    expect(registrableDomain('ETHZ.CH')).toBe('ethz.ch');
    expect(registrableDomain('mail.cs.u-tokyo.ac.jp')).toBe('u-tokyo.ac.jp');
    expect(registrableDomain('students.anu.edu.au')).toBe('anu.edu.au');
    expect(registrableDomain('www.mit.edu')).toBe('mit.edu');
    expect(registrableDomain('cs.stanford.edu.')).toBe('stanford.edu');
  });

  it('I-icon-2: a domain the sign-up allowlist names is the institution’s own, wherever the suffix rule would cut', () => {
    const listed = (d: string) => d === 'cs.example-uni.edu';
    expect(registrableDomain('a.b.cs.example-uni.edu', listed)).toBe('cs.example-uni.edu');
    expect(registrableDomain('x.example-uni.edu', listed)).toBe('example-uni.edu');
  });

  it('I-icon-3: a shared hosting suffix is not special-cased (accepted): github.io is one domain', () => {
    expect(registrableDomain('lab.someone.github.io')).toBe('github.io');
  });

  it('I-icon-4: what is not a name gives null', () => {
    for (const host of [
      '',
      '   ',
      'localhost',
      '127.0.0.1',
      '10.0.0.1',
      'a@b.org',
      'a b.org',
      'x/y.org',
      '-a.org',
      'a..org',
    ]) {
      expect(registrableDomain(host), host).toBeNull();
    }
  });
});

describe('free-mail and generic providers', () => {
  it('I-icon-5: the common free-mail providers and their main country variants are generic', () => {
    for (const d of [
      'gmail.com',
      'googlemail.com',
      'outlook.com',
      'hotmail.com',
      'live.com',
      'icloud.com',
      'me.com',
      'proton.me',
      'protonmail.com',
      'yahoo.com',
      'yahoo.co.uk',
      'yahoo.fr',
      'gmx.de',
      'gmx.net',
      'gmx.ch',
      'web.de',
      'aol.com',
      'qq.com',
      '163.com',
      'hotmail.fr',
      'outlook.de',
    ]) {
      expect(isGenericDomain(d), d).toBe(true);
    }
    for (const d of ['ethz.ch', 'ox.ac.uk', 'mit.edu', 'live.ac.uk', 'gmxuni.de']) {
      expect(isGenericDomain(d), d).toBe(false);
    }
  });
});

describe('the domain an institution’s icon is taken from', () => {
  it('I-icon-6: two accounts of one domain give it', () => {
    expect(chooseInstitutionDomain([at('a', 'ada@ethz.ch'), at('b', 'bo@ethz.ch')])).toBe('ethz.ch');
  });

  it('I-icon-7: one account is enough, as it is for an institution to be shown; no account gives none', () => {
    expect(chooseInstitutionDomain([at('a', 'ada@ethz.ch')])).toBe('ethz.ch');
    expect(chooseInstitutionDomain([at('a', 'ada@inf.ethz.ch')])).toBe('ethz.ch');
    expect(chooseInstitutionDomain([])).toBeNull();
    // An address with no domain part counts for nothing.
    expect(chooseInstitutionDomain([at('a', 'ada'), at('b', '@ethz.ch')])).toBeNull();
  });

  it('I-icon-8: subdomains of one institution are one domain', () => {
    expect(
      chooseInstitutionDomain([at('a', 'ada@cs.ox.ac.uk'), at('b', 'bo@maths.ox.ac.uk'), at('c', 'cy@ox.ac.uk')]),
    ).toBe('ox.ac.uk');
  });

  it('I-icon-9: a tie gives none, and a clear winner wins over a smaller group', () => {
    expect(chooseInstitutionDomain([at('a', 'a@one.edu'), at('b', 'b@two.edu')])).toBeNull();
    expect(chooseInstitutionDomain([at('a', 'a@one.edu'), at('b', 'b@one.edu'), at('c', 'c@two.edu')])).toBe('one.edu');
    expect(
      chooseInstitutionDomain([at('a', 'a@one.edu'), at('b', 'b@one.edu'), at('c', 'c@two.edu'), at('d', 'd@two.edu')]),
    ).toBeNull();
    expect(
      chooseInstitutionDomain([
        at('a', 'a@one.edu'),
        at('b', 'b@one.edu'),
        at('c', 'c@one.edu'),
        at('d', 'd@two.edu'),
        at('e', 'e@two.edu'),
      ]),
    ).toBe('one.edu');
  });

  it('I-icon-10: free-mail providers never count, however many use them', () => {
    const many = ['a', 'b', 'c', 'd'].map((id) => at(id, `${id}@gmail.com`));
    expect(chooseInstitutionDomain(many)).toBeNull();
    expect(chooseInstitutionDomain([...many, at('e', 'e@uni.edu'), at('f', 'f@uni.edu')])).toBe('uni.edu');
    expect(chooseInstitutionDomain([at('a', 'a@yahoo.co.uk'), at('b', 'b@yahoo.co.uk')])).toBeNull();
  });

  it('I-icon-11: the platform’s own domains never count', () => {
    const staff = [at('a', 'a@qedmarket.com'), at('b', 'b@qedmarket.com')];
    expect(chooseInstitutionDomain(staff, { own: ['qedmarket.com'] })).toBeNull();
    expect(chooseInstitutionDomain(staff.slice(0, 1), { own: ['qedmarket.com'] })).toBeNull();
    expect(
      chooseInstitutionDomain([...staff, at('c', 'c@uni.edu'), at('d', 'd@uni.edu')], { own: ['qedmarket.com'] }),
    ).toBe('uni.edu');
  });

  it('I-icon-12: an account counts once however many addresses it has', () => {
    // Counted twice, `one.edu` would win over `two.edu`; counted once, they tie.
    expect(chooseInstitutionDomain([at('a', 'a@one.edu'), at('a', 'a2@one.edu'), at('b', 'b@two.edu')])).toBeNull();
    expect(chooseInstitutionDomain([at('a', 'a@uni.edu'), at('a', 'a2@uni.edu')])).toBe('uni.edu');
  });

  it('I-icon-13: the allowlist decides the domain of an address when it names one', () => {
    const listed = (email: string) => (email.endsWith('@physics.example.edu') ? 'example.edu' : null);
    expect(chooseInstitutionDomain([at('a', 'a@physics.example.edu'), at('b', 'b@example.edu')], { listed })).toBe(
      'example.edu',
    );
  });

  it('I-icon-14: only the domain comes out: never an address', () => {
    const chosen = chooseInstitutionDomain([at('a', 'ada.lovelace@ethz.ch'), at('b', 'bo@ethz.ch')]);
    expect(chosen).toBe('ethz.ch');
    expect(String(chosen)).not.toMatch(/@|ada|lovelace/);
  });
});
