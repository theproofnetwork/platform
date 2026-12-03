import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RankingTable } from '@/app/ranking/RankingRows';
import { AccountSummary } from '@/app/account/AccountSummary';
import PrivacyPage from '@/app/privacy/page';
import {
  INSTITUTION_HIDDEN_BY_PERSON_TEXT,
  INSTITUTION_MIN_ACCOUNTS,
  institutionHiddenText,
  ownInstitutionHiddenText,
} from '@/lib/settings';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), usePathname: () => '/ranking' }));

/**
 * Issues #343 and #370: an institution is shown once at least a minimum number of confirmed accounts are from it (a
 * setting, 1 at the start), and a person can hide theirs. What the pages say about it.
 */
describe('the institution minimum and the person’s switch (#370)', () => {
  it('F-370-AC1: the minimum starts at 1, and the setting’s range is 1 to 1000', () => {
    expect(INSTITUTION_MIN_ACCOUNTS).toEqual({ default: 1, min: 1, max: 1000 });
  });

  it('F-370-AC2: the privacy page says what is shown, that totals include people who hide, and names no number', () => {
    const privacy = renderToStaticMarkup(createElement(PrivacyPage))
      .replace(/<[^>]+>/g, '')
      .replace(/&#x27;/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/\s+/g, ' ');
    expect(privacy).toContain('unless you turn off "Show my institution" on your account page (it is on until you do)');
    expect(privacy).toContain('only once at least a minimum number of confirmed accounts are from it');
    expect(privacy).toContain('Totals count everyone');
    expect(privacy).toContain("your numbers still count in your institution's totals");
    // The number is the admins' to set: the page never says one.
    expect(privacy).not.toContain('more than 5');
    expect(privacy).not.toMatch(/at least \d/);
  });

  it('F-370-AC3: the placeholder on the ranking says why, from the setting, and never the name', () => {
    expect(institutionHiddenText(3)).toBe('Hidden until 3 people from it sign up');
    expect(INSTITUTION_HIDDEN_BY_PERSON_TEXT).toBe('This person hides their institution');
    const row = {
      rank: 1,
      listed: true,
      handle: 'ada',
      isBot: false,
      official: false,
      institution: null as string | null,
      institutionHidden: true,
      institutionHiddenReason: 'too_few' as 'person' | 'too_few' | null,
      netWorthMicro: '1000000000',
      profitMicro: '0',
      realisedMicro: null,
      winRate: null,
      volumeMicro: '0',
      openedMarkets: 0,
      proofs: 0,
    };
    const render = (r: typeof row, institutionMinAccounts?: number) =>
      renderToStaticMarkup(
        createElement(RankingTable, {
          rows: [r],
          me: null,
          withInstitution: true,
          columns: 9,
          head: null,
          institutionMinAccounts,
        }),
      );
    // Too few: the number is the setting's.
    const few = render(row, 3);
    expect(few).toContain('data-institution-hidden="too_few"');
    expect(few).toContain('aria-label="Institution hidden. Hidden until 3 people from it sign up"');
    expect(render(row, 12)).toContain('Hidden until 12 people from it sign up');
    // The person hides it: a different text, whatever the setting.
    const person = render({ ...row, institutionHiddenReason: 'person' }, 3);
    expect(person).toContain('data-institution-hidden="person"');
    expect(person).toContain(`aria-label="Institution hidden. ${INSTITUTION_HIDDEN_BY_PERSON_TEXT}"`);
    expect(person).not.toContain('Hidden until');
    // No institution at all (an agent's account): no placeholder.
    const none = render({ ...row, institutionHidden: false, institutionHiddenReason: null });
    expect(none).not.toContain('data-institution-hidden');
    // Shown: the name, linking to its board.
    const shown = render({
      ...row,
      institution: 'ETH Zurich',
      institutionHidden: false,
      institutionHiddenReason: null,
    });
    expect(shown).toContain('>ETH Zurich</a>');
    expect(shown).not.toContain('data-institution-hidden');
  });

  it('F-370-AC4: on your account page, hovering your institution says why others do not see it', () => {
    const props = {
      displayName: 'Ada',
      handle: 'ada',
      balanceMicro: 0n,
      email: 'ada@small.edu',
      institution: 'Small College',
    };
    expect(ownInstitutionHiddenText('too_few', 4)).toBe(
      'Others don’t see it yet: hidden until 4 people from it sign up',
    );
    expect(ownInstitutionHiddenText('person', 1)).toBe('Others don’t see it: you hide it');
    const few = renderToStaticMarkup(
      createElement(AccountSummary, { ...props, institutionHiddenReason: 'too_few', institutionMinAccounts: 4 }),
    );
    expect(few).toContain('data-institution-hidden="too_few"');
    expect(few).toContain('aria-label="Small College. Others don’t see it yet: hidden until 4 people from it sign up"');
    const person = renderToStaticMarkup(createElement(AccountSummary, { ...props, institutionHiddenReason: 'person' }));
    expect(person).toContain('data-institution-hidden="person"');
    expect(person).toContain('aria-label="Small College. Others don’t see it: you hide it"');
    // Shown to others: plain text.
    const shown = renderToStaticMarkup(createElement(AccountSummary, { ...props, institutionHiddenReason: null }));
    expect(shown).not.toContain('data-institution-hidden');
    expect(shown).toContain('>Small College</dd>');
  });
});
