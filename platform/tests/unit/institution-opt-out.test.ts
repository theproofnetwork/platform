import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AccountSummary } from '@/app/account/AccountSummary';
import PrivacyPage from '@/app/privacy/page';
import { RankingTable } from '@/app/ranking/RankingRows';
import { INSTITUTION_HIDDEN_BY_PERSON_TEXT } from '@/lib/settings';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), usePathname: () => '/ranking' }));

/** Issue #370: the switch, what hiding looks like, and what the privacy page says. */
describe('hiding one’s institution (#370)', () => {
  it('F-370-AC4: a hidden institution is redacted on the ranking, "This person hides their institution", never its name', () => {
    expect(INSTITUTION_HIDDEN_BY_PERSON_TEXT).toBe('This person hides their institution');
    const row = {
      rank: 1,
      listed: true,
      handle: 'ada',
      isBot: false,
      official: false,
      institution: null as string | null,
      institutionHidden: true,
      netWorthMicro: '1000000000',
      profitMicro: '0',
      realisedMicro: null as string | null,
      winRate: null as number | null,
      volumeMicro: '0',
      openedMarkets: 0,
      proofs: 0,
    };
    const render = (r: typeof row) =>
      renderToStaticMarkup(
        createElement(RankingTable, { rows: [r], me: null, withInstitution: true, columns: 9, head: null }),
      );
    const hidden = render(row);
    expect(hidden).toContain('data-institution-hidden');
    expect(hidden).toContain('aria-label="Institution hidden. This person hides their institution"');
    expect(render({ ...row, institutionHidden: false })).not.toContain('data-institution-hidden');
    expect(render({ ...row, institution: 'ETH Zurich', institutionHidden: false })).toContain('>ETH Zurich</a>');
  });

  it('F-370-AC5: the account page has the switch, and its summary says when others don’t see the institution', () => {
    const page = readFileSync('src/app/account/page.tsx', 'utf8');
    expect(page).toMatch(/field="showInstitution"[^]*label=\{`Show \$\{account\.institution\} on the ranking`\}/);
    const props = {
      displayName: 'Ada',
      handle: 'ada',
      balanceMicro: 0n,
      email: 'ada@small.edu',
      institution: 'Small College',
    };
    const off = renderToStaticMarkup(createElement(AccountSummary, { ...props, institutionHiddenReason: 'person' }));
    expect(off).toContain('Others don’t see it: you hide it');
    expect(
      renderToStaticMarkup(createElement(AccountSummary, { ...props, institutionHiddenReason: null })),
    ).not.toContain('data-institution-hidden');
  });

  it('F-370-AC6: the privacy page says the institution is shown unless turned off', () => {
    const privacy = renderToStaticMarkup(createElement(PrivacyPage))
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ');
    expect(privacy).toContain('your institution (unless you turn that off on your account page)');
    expect(privacy).not.toMatch(/more than 5/);
  });
});
