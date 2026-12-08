import { describe, expect, it } from 'vitest';
import { closestRorDomain, readSuffixRules } from '../../scripts/ror-domain-match';

const suffixes = readSuffixRules('cn\nedu.cn\nch\nck\n*.ck\n!www.ck\ngithub.io\n');

describe('ROR domain matching', () => {
  it('walks through unregistered intermediate domains and uses the closest claim', () => {
    const claims = new Map([
      ['uni.edu.cn', 'university'],
      ['dept.uni.edu.cn', 'department'],
    ]);
    expect(closestRorDomain('students.mail.uni.edu.cn', suffixes, claims)).toBe('university');
    expect(closestRorDomain('mail.dept.uni.edu.cn', suffixes, claims)).toBe('department');
  });

  it('stops at a known unusable or ambiguous child claim', () => {
    const claims = new Map([['uni.edu.cn', 'university'], ['dept.uni.edu.cn', null]]);
    expect(closestRorDomain('mail.dept.uni.edu.cn', suffixes, claims)).toBeNull();
  });

  it('never crosses a public or private suffix and honors wildcard exceptions', () => {
    const claims = new Map([
      ['edu.cn', 'registry'],
      ['github.io', 'shared hosting'],
      ['org.ck', 'wildcard suffix'],
      ['www.ck', 'exception'],
    ]);
    expect(closestRorDomain('mail.uni.edu.cn', suffixes, claims)).toBeNull();
    expect(closestRorDomain('other.github.io', suffixes, claims)).toBeNull();
    expect(closestRorDomain('school.org.ck', suffixes, claims)).toBeNull();
    expect(closestRorDomain('mail.www.ck', suffixes, claims)).toBe('exception');
  });
});
