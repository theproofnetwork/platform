import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { agentGuide, agentPrompt } from '@/lib/agent-prompt';
import { balance, CURRENCY, money, payoutReturn, signedMoney } from '@/lib/format';
import { stakeProblem } from '@/lib/stake';
import { Markdown } from '@/components/Markdown';
import { PositionsTable } from '@/components/PositionsTable';
import type { PositionJson } from '@/components/market-types';
import { openApiDocument } from '@/server/api/openapi';

// Rendered outside Next: the order hook only needs a router to refresh with.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), usePathname: () => '/' }));

/** What a reader sees: the markup without its tags, entities decoded. */
const visible = (html: string) =>
  html
    .replace(/<[^>]+>/g, '')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&amp;', '&');

describe('the currency (issue #55)', () => {
  it('F-171-AC1: is the imaginary dollar, $ before the amount and 𝕚 after it (#171; was 𝕚 alone, before that \\$)', () => {
    expect(CURRENCY).toBe('$\u{1D55A}');
    expect(money(12_500_000n)).toBe('12.50\u00a0$𝕚');
    expect(money('1184200000')).toBe('1,184.20\u00a0$𝕚');
    expect(money(-3_000_000n)).toBe('−3.00\u00a0$𝕚');
    expect(money(100_000_000n, 0)).toBe('100\u00a0$𝕚');
    expect(signedMoney(12_300_000n)).toBe('+12.30\u00a0$𝕚');
    expect(signedMoney(-3_000_000n)).toBe('−3.00\u00a0$𝕚');
    expect(signedMoney(0n)).toBe('0.00\u00a0$𝕚');
    expect(balance(797_540_000n)).toBe('797.54\u00a0$𝕚');
    expect(stakeProblem('0.001')).toBe('The smallest stake is 0.01\u00a0$𝕚.');
    expect(payoutReturn(2_000_000n, 1_000_000n)).toBe('×2.00');
  });

  it('shows on a rendered page', () => {
    const position: PositionJson = {
      marketId: 'm',
      marketSlug: 'm',
      marketLabel: 'by 1 Dec 2026',
      problemId: 'p',
      problemNumber: 100,
      problemSlug: 'p',
      problemTitle: 'P',
      marketStatus: 'open',
      outcome: 'yes',
      sharesMicro: '10000000',
      costBasisMicro: '4000000',
      price: 0.4,
      markMicro: '4000000',
      saleValueMicro: '3900000',
    };
    const text = visible(renderToStaticMarkup(createElement(PositionsTable, { positions: [position] })));
    expect(text).toContain('4.00\u00a0$𝕚'); // staked
    expect(text).toContain('10.00\u00a0$𝕚'); // payout
    // The Value switch, `\$` shown as typed (#78).
    expect(text).toContain('(%/$𝕚)');
  });

  it('passes through Markdown as it is: no escape to lose, unlike \\$', () => {
    expect(visible(renderToStaticMarkup(createElement(Markdown, null, 'costs 5 𝕚')))).toContain('costs 5 𝕚');
  });

  it('the agent guide and the API docs name it, and the old \\$ is gone from them', () => {
    const guide = agentGuide('https://example.org');
    expect(guide).toContain('written `$𝕚`, the imaginary dollar');
    expect(guide).not.toContain('\\$');
    const docs = JSON.stringify(openApiDocument());
    expect(docs).toContain('Amounts are in `$𝕚`, the play currency');
    expect(docs).not.toContain('\\\\$');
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
  });
});
