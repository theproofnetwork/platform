import { domainToASCII } from 'node:url';

/** Public Suffix List rules, including private suffixes, wildcards, and exceptions. */
export function readSuffixRules(text: string): Set<string> {
  const rules = new Set<string>();
  for (const line of text.split('\n')) {
    const rule = line.trim();
    if (!rule || rule.startsWith('//')) continue;
    const prefix = rule.startsWith('!') ? '!' : rule.startsWith('*.') ? '*.' : '';
    const ascii = domainToASCII(rule.slice(prefix.length));
    if (ascii) rules.add(prefix + ascii);
  }
  return rules;
}

/** Never leave the registrable domain. A null record is an ambiguous or ineligible claim and ends the search. */
export function closestRorDomain<T>(domain: string, rules: ReadonlySet<string>, records: ReadonlyMap<string, T | null>): T | null {
  const labels = domain.split('.');
  let suffixLength = 1;
  for (let i = 0; i < labels.length; i++) {
    const suffix = labels.slice(i).join('.');
    const length = labels.length - i;
    if (rules.has('!' + suffix)) {
      suffixLength = length - 1;
      break;
    }
    if (rules.has(suffix)) suffixLength = Math.max(suffixLength, length);
    if (i > 0 && rules.has('*.' + suffix)) suffixLength = Math.max(suffixLength, length + 1);
  }
  for (let i = 0; labels.length - i > suffixLength; i++) {
    const candidate = labels.slice(i).join('.');
    if (records.has(candidate)) return records.get(candidate) ?? null;
  }
  return null;
}
