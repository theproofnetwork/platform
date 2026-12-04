import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  bannerHeldClosed,
  closedCookieValue,
  factToken,
  hasClosedCookie,
  parseClosedCookie,
  REOPEN_COOKIE,
  shouldShowBanner,
  STATS_BANNER_CLOSED_DAYS,
  STATS_BANNER_FORGET_DAYS,
} from '@/lib/stats-banner';

/** #372: when a closed bar of the site's numbers comes back. A pure function of the cookie, the facts and the time. */

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-04T12:00:00Z');
const volume = { key: 'volume', period: '7d' };
const accounts = { key: 'accounts', period: 'all' };
const agents = { key: 'activeAgents', period: '7d' };
const live = { key: 'liveVisitors', period: 'now' };

/** A bar closed `days` days before `NOW` while it showed `shown`. */
const closedAgo = (days: number, shown: { key: string; period: string }[]) =>
  parseClosedCookie(closedCookieValue(NOW - days * DAY, shown.map(factToken)));

describe('the cookie of a closed bar (#372)', () => {
  it('I372-AC17: writes when and which facts, in characters a cookie value allows, and reads the same back', () => {
    const value = closedCookieValue(NOW, [factToken(volume), factToken(accounts)]);
    expect(value).toMatch(/^v2\.[0-9a-z]+\.[A-Za-z0-9+-]+$/);
    expect(parseClosedCookie(value)).toEqual({ closedAt: NOW, closedKeys: ['accounts-all', 'volume-7d'] });
    // No facts shown: an empty list, not an unknown one.
    expect(parseClosedCookie(closedCookieValue(NOW, []))).toEqual({ closedAt: NOW, closedKeys: [] });
  });

  it('I372-AC17: the same facts in any order give the same cookie, and a repeated fact is one', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('volume-7d', 'accounts-all', 'activeAgents-7d', 'institutions-now')),
        (tokens) => {
          const a = closedCookieValue(NOW, tokens);
          expect(closedCookieValue(NOW, [...tokens].reverse())).toBe(a);
          expect(closedCookieValue(NOW, [...tokens, ...tokens])).toBe(a);
          expect(parseClosedCookie(a)?.closedKeys).toEqual([...new Set(tokens)].sort());
        },
      ),
    );
  });

  it('I372-AC17: a cookie of the first version, "1", still means closed, with no time and no facts known', () => {
    expect(parseClosedCookie('1')).toEqual({ closedAt: null, closedKeys: null });
  });

  it('I372-AC17: no cookie, or one that cannot be read, is no cookie at all', () => {
    for (const raw of [undefined, null, '', 'yes', 'v2', 'v2.zz.<script>', 'v1.abc.x', 'v2.' + 'z'.repeat(20) + '.x']) {
      expect(parseClosedCookie(raw)).toBeNull();
    }
  });
});

describe('when a closed bar comes back (#372)', () => {
  it('I372-AC18: never closed: shown when there is something to say, not when there is nothing', () => {
    expect(shouldShowBanner(null, [volume], NOW)).toBe(true);
    expect(shouldShowBanner(null, [], NOW)).toBe(false);
    expect(closedAgo(30, [volume]) && shouldShowBanner(closedAgo(30, [volume]), [], NOW)).toBe(false);
  });

  it('I372-AC18: never within the week after it was closed, however good the numbers', () => {
    for (const days of [0, 1, 3, 6.9]) {
      expect(bannerHeldClosed(closedAgo(days, [volume]), NOW)).toBe(true);
      expect(shouldShowBanner(closedAgo(days, [volume]), [volume, accounts, agents], NOW)).toBe(false);
    }
    expect(STATS_BANNER_CLOSED_DAYS).toBe(7);
  });

  it('I372-AC18: after the week, the same facts do not bring it back; a different one does', () => {
    const closed = closedAgo(8, [volume, accounts]);
    expect(bannerHeldClosed(closed, NOW)).toBe(false);
    expect(shouldShowBanner(closed, [volume, accounts], NOW)).toBe(false);
    // A fact that was shown and has dropped out is not "new"; a subset of what was closed does not return it.
    expect(shouldShowBanner(closed, [accounts], NOW)).toBe(false);
    // The same number with another period is another fact.
    expect(shouldShowBanner(closed, [{ key: 'volume', period: '24h' }], NOW)).toBe(true);
    expect(shouldShowBanner(closed, [volume, accounts, agents], NOW)).toBe(true);
  });

  it('I372-AC18: a fact that is only true this moment (people on the site now) never brings it back', () => {
    const closed = closedAgo(10, [volume]);
    expect(shouldShowBanner(closed, [volume, live], NOW)).toBe(false);
    expect(shouldShowBanner(closed, [live], NOW)).toBe(false);
    expect(shouldShowBanner(closed, [live, agents], NOW)).toBe(true);
  });

  it('I372-AC18: after a month it is forgotten, and the bar shows again with whatever there is', () => {
    expect(STATS_BANNER_FORGET_DAYS).toBe(30);
    const old = closedAgo(31, [volume, accounts]);
    expect(shouldShowBanner(old, [volume, accounts], NOW)).toBe(true);
    expect(shouldShowBanner(old, [live], NOW)).toBe(true);
    expect(shouldShowBanner(old, [], NOW)).toBe(false);
    // Just under a month and nothing new: still closed.
    expect(shouldShowBanner(closedAgo(29.9, [volume]), [volume], NOW)).toBe(false);
  });

  it('I372-AC18: a cookie of the first version holds the bar closed, as it did, and says nothing else', () => {
    const old = parseClosedCookie('1');
    expect(bannerHeldClosed(old, NOW)).toBe(true);
    expect(shouldShowBanner(old, [volume, accounts, agents], NOW)).toBe(false);
  });

  it('I372-AC18: a time in the future is not believed: the bar is shown rather than held closed by a wrong clock', () => {
    const future = parseClosedCookie(closedCookieValue(NOW + 3 * DAY, [factToken(volume)]));
    expect(bannerHeldClosed(future, NOW)).toBe(false);
    expect(shouldShowBanner(future, [volume], NOW)).toBe(true);
  });

  it('I372-AC18: for any cookie, time and facts: closed for a week, open after a month, in between only for the new', () => {
    const fact = fc.constantFrom(volume, accounts, agents, live, { key: 'newAccounts', period: '30d' });
    fc.assert(
      fc.property(
        fc.array(fact, { maxLength: 5 }),
        fc.array(fact, { minLength: 1, maxLength: 5 }),
        fc.integer({ min: 0, max: 60 * DAY }),
        (was, now, age) => {
          const closed = parseClosedCookie(closedCookieValue(NOW - age, was.map(factToken)));
          const shown = shouldShowBanner(closed, now, NOW);
          if (age < STATS_BANNER_CLOSED_DAYS * DAY) expect(shown).toBe(false);
          else if (age >= STATS_BANNER_FORGET_DAYS * DAY) expect(shown).toBe(true);
          else {
            const seen = new Set(was.map(factToken));
            expect(shown).toBe(now.some((h) => h.key !== 'liveVisitors' && !seen.has(factToken(h))));
          }
        },
      ),
    );
  });
});

describe('opening a closed bar again (#372)', () => {
  it('I372-AC18: a browser that closed the bar can open it again from the numbers page: the cookie is seen, and removed', () => {
    const value = closedCookieValue(NOW, [factToken(volume)]);
    expect(hasClosedCookie(`theme=dark; stats_banner_closed=${value}; other=1`)).toBe(true);
    expect(hasClosedCookie(`stats_banner_closed=1`)).toBe(true);
    expect(hasClosedCookie('')).toBe(false);
    expect(hasClosedCookie('theme=dark; not_stats_banner_closed=1')).toBe(false);
    // The assignment that removes it: the same name and path, no value, already expired.
    expect(REOPEN_COOKIE.startsWith('stats_banner_closed=; path=/; max-age=0;')).toBe(true);
  });
});
