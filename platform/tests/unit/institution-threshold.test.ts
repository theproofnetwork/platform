import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RankingTable } from '@/app/ranking/RankingRows';
import { AccountSummary } from '@/app/account/AccountSummary';
import PrivacyPage from '@/app/privacy/page';
import { INSTITUTION_HIDDEN_TEXT, INSTITUTION_SHOWN_ABOVE } from '@/lib/ranking';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), usePathname: () => '/ranking' }));

/** Issue #343: one documented threshold, and the privacy page says it. */
describe('the institution threshold (#343)', () => {
  it('F-343-AC4: one constant, and the privacy page says an institution is shown only above it', () => {
    expect(INSTITUTION_SHOWN_ABOVE).toBe(5);
    const privacy = renderToStaticMarkup(createElement(PrivacyPage))
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ');
    expect(privacy).toContain('your institution (only once more than 5 confirmed accounts are from it)');
  });

  it('F-343-AC5: a hidden institution shows as a greyed placeholder that says why, never its name', () => {
    expect(INSTITUTION_HIDDEN_TEXT).toBe('Hidden until more than 5 people from it sign up');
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
      realisedMicro: null,
      winRate: null,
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
    expect(hidden).toContain(`aria-label="Institution hidden. ${INSTITUTION_HIDDEN_TEXT}"`);
    // An agent's account, with no institution at all: no placeholder.
    expect(render({ ...row, institutionHidden: false })).not.toContain('data-institution-hidden');
    // Shown: the name, linking to its board.
    const shown = render({ ...row, institution: 'ETH Zurich', institutionHidden: false });
    expect(shown).toContain('>ETH Zurich</a>');
    expect(shown).not.toContain('data-institution-hidden');
  });

  it('F-343-AC3: on your account page, a hidden institution says on hover that others do not see it yet', () => {
    const props = {
      displayName: 'Ada',
      handle: 'ada',
      balanceMicro: 0n,
      email: 'ada@small.edu',
      institution: 'Small College',
    };
    const hidden = renderToStaticMarkup(createElement(AccountSummary, { ...props, institutionPublic: false }));
    expect(hidden).toContain('data-institution-hidden');
    expect(hidden).toContain(
      `aria-label="Small College. Others don&#x27;t see it yet: ${INSTITUTION_HIDDEN_TEXT.toLowerCase()}"`,
    );
    const shown = renderToStaticMarkup(createElement(AccountSummary, { ...props, institutionPublic: true }));
    expect(shown).not.toContain('data-institution-hidden');
    expect(shown).toContain('>Small College</dd>');
  });
});
