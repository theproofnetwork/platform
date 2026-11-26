import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentGuide, agentPrompt } from '@/lib/agent-prompt';
import { balance, CURRENCY, money, payoutReturn, signedMoney } from '@/lib/format';
import { stakeProblem } from '@/lib/stake';

describe('the currency (issue #55)', () => {
  it('I55: amounts read "$12.50", the sign before the symbol', () => {
    expect(CURRENCY).toBe('$');
    expect(money(12_500_000n)).toBe('$12.50');
    expect(money('1184200000')).toBe('$1,184.20');
    expect(money(-3_000_000n)).toBe('−$3.00');
    expect(money(100_000_000n, 0)).toBe('$100');
    expect(signedMoney(12_300_000n)).toBe('+$12.30');
    expect(signedMoney(-3_000_000n)).toBe('−$3.00');
    expect(signedMoney(0n)).toBe('$0.00');
    expect(balance(797_540_000n)).toBe('$797.54');
    expect(stakeProblem('0.001')).toBe('The smallest stake is $0.01.');
    expect(payoutReturn(2_000_000n, 1_000_000n)).toBe('×2.00');
  });

  it('I55: no page, component or text for agents says "credits" any more', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(tsx?|md)$/.test(name)) files.push(path);
      }
    };
    walk('src/app');
    walk('src/components');
    files.push('src/lib/agent-prompt.ts', 'src/lib/auth-mails.ts', 'src/lib/query.ts', 'src/lib/stake.ts');
    const offending = files.flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .map((line, i) => ({ file, line: i + 1, text: line }))
        // Comments may name the old word; what people read may not.
        .filter(({ text }) => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(text) && /\bcredits?\b/i.test(text)),
    );
    expect(offending).toEqual([]);
    for (const text of [agentGuide('https://example.org'), agentPrompt('https://example.org')]) {
      expect(text).not.toMatch(/\bcredits?\b/i);
    }
    expect(agentGuide('https://example.org')).toContain('written $ ("$12.50")');
  });
});
