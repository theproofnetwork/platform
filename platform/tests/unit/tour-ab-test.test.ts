import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import PrivacyPage from '@/app/privacy/page';
import { HomeTour } from '@/components/GettingStarted';
import { abTagged } from '@/lib/analytics';
import {
  keepTourArm,
  TOUR_COOKIE,
  TOUR_TEST_RUNNING,
  tourArm,
  tourFromDocument,
  tourTag,
  type TourArm,
} from '@/lib/tutorial';

// The tour's stylesheet: PostCSS can't load it here, and it plays no part in what is rendered.
vi.mock('@/components/onboarding.css', () => ({}));
// Whether the headline test runs, as each test sets it: it is paused in the code.
const headlineRunning = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/headline', async (original) => {
  const real = await original<typeof import('@/lib/headline')>();
  return { ...real, headlineFromDocument: (cookie: string) => real.headlineFromDocument(cookie, headlineRunning.on) };
});

/** What a reader sees: the markup without its tags, entities decoded. */
const visible = (html: string) =>
  html
    .replace(/<[^>]+>/g, '')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&amp;', '&');

/** A `document` whose cookie jar keeps every cookie set, as a browser's does. */
function jar(initial = '') {
  const cookies = new Map<string, string>();
  for (const c of initial.split('; ').filter(Boolean)) cookies.set(c.split('=')[0], c);
  return {
    get cookie() {
      return [...cookies.values()].join('; ');
    },
    set cookie(v: string) {
      const pair = v.split(';')[0];
      cookies.set(pair.split('=')[0], pair);
    },
  };
}

const home = (arm: TourArm | undefined) =>
  renderToStaticMarkup(createElement(HomeTour, { arm, signedIn: false, example: undefined }));

describe('the getting-started tour A/B test (#194)', () => {
  it('F-194-AC1: a new visitor gets an arm, about half each, and keeps it', () => {
    expect(TOUR_TEST_RUNNING).toBe(true);
    expect(tourArm(undefined, false, () => 0.1)).toBe('four-steps');
    expect(tourArm(undefined, false, () => 0.9)).toBe('no-tour');
    // A fair coin: over many visitors, close to half each.
    let seed = 1;
    const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const arms = Array.from({ length: 10_000 }, () => tourArm(undefined, false, random));
    const noTour = arms.filter((a) => a === 'no-tour').length;
    expect(noTour).toBeGreaterThan(4_700);
    expect(noTour).toBeLessThan(5_300);
    // Kept: the cookie's arm wins over the coin, and over the state that makes a visitor returning.
    expect(tourArm('no-tour', false, () => 0.1)).toBe('no-tour');
    expect(tourArm('four-steps', true, () => 0.9)).toBe('four-steps');
    // A returning visitor (the tour's state already there) is in no arm: the page as it was.
    expect(tourArm(undefined, true, () => 0.9)).toBeUndefined();
    expect(tourArm('zzz', false, () => 0.9)).toBe('no-tour');
    // Paused: no arm for anyone.
    expect(tourArm('no-tour', false, () => 0.9, false)).toBeUndefined();

    // The cookie: set once for a year, read back; a second visit is not a new assignment.
    const doc = jar('x=1');
    expect(keepTourArm('no-tour', doc)).toBe(true);
    expect(doc.cookie).toBe(`x=1; ${TOUR_COOKIE}=no-tour`);
    expect(tourFromDocument(doc.cookie)).toBe('no-tour');
    expect(keepTourArm('no-tour', doc)).toBe(false);
    const written: string[] = [];
    keepTourArm('four-steps', {
      get cookie() {
        return '';
      },
      set cookie(v: string) {
        written.push(v);
      },
    });
    expect(written).toEqual([`tour=four-steps; path=/; max-age=${365 * 86_400}; samesite=lax`]);
    expect(tourFromDocument('tour=other')).toBeUndefined();
    expect(tourFromDocument('tour=no-tour', false)).toBeUndefined();
  });

  it('F-194-AC2: in no-tour the four steps are not shown but a link opens them; in four-steps, as before', () => {
    const shown = home('four-steps');
    expect(shown).toContain('aria-label="How it works"');
    expect(visible(shown)).toContain('Markets on math problems');
    expect(visible(shown)).toContain('A proof closes the market');
    expect(visible(shown)).not.toContain('[getting started]');
    // A visitor in no arm (returning, or the test paused) sees the page as it was.
    expect(home(undefined)).toBe(shown);

    const hidden = home('no-tour');
    expect(hidden).not.toContain('aria-label="How it works"');
    expect(visible(hidden)).not.toContain('Markets on math problems');
    // Still reachable by hand: the link opens the tour's dialog.
    expect(visible(hidden)).toContain('[getting started]');
    expect(hidden).toMatch(/<button[^>]*aria-haspopup="dialog"[^>]*>\[getting started\]<\/button>/);
  });

  it('F-194-AC3: every hit is tagged with the arm, and every event (the tour’s, sign-up, trades) carries it', () => {
    const cookie = 'x=1; tour=no-tour';
    // A page view: the tag, so the dashboard filters by arm.
    expect(abTagged({ url: '/' }, cookie)).toEqual({ url: '/', tag: tourTag('no-tour') });
    expect(tourTag('four-steps')).toBe('tour-four-steps');
    // Events: the arm in their data too, with what they already carried.
    expect(abTagged({ url: '/', name: 'tutorial_opened', data: { variant: 'four-steps' } }, cookie)).toEqual({
      url: '/',
      tag: 'tour-no-tour',
      name: 'tutorial_opened',
      data: { variant: 'four-steps', tour: 'no-tour' },
    });
    expect(abTagged({ name: 'tour_assigned' }, 'tour=four-steps').data).toEqual({ tour: 'four-steps' });
    expect(abTagged({ name: 'signup_submitted' }, cookie).data).toEqual({ tour: 'no-tour' });
    expect(abTagged({ name: 'order_placed', data: { side: 'buy', outcome: 'yes' } }, cookie).data).toEqual({
      side: 'buy',
      outcome: 'yes',
      tour: 'no-tour',
    });
    // No arm: nothing added.
    expect(abTagged({ url: '/', name: 'signup_submitted' }, 'x=1')).toEqual({ url: '/', name: 'signup_submitted' });

    // While the headline test runs it holds the tag (one per hit); the events still carry the tour's arm.
    headlineRunning.on = true;
    try {
      const both = abTagged({ name: 'order_placed', data: {} }, 'headline=a; tour=no-tour');
      expect(both.tag).toBe('headline-a');
      expect(both.data).toEqual({ tour: 'no-tour' });
    } finally {
      headlineRunning.on = false;
    }
  });

  it('F-194-AC4: the privacy notice names the arm’s cookie and that visits are marked with it', () => {
    const text = visible(renderToStaticMarkup(createElement(PrivacyPage))).replace(/\s+/g, ' ');
    expect(text).toContain('which version of the home page you were shown while we compare two');
    expect(text).toContain('your visits are marked with the version you were shown');
    expect(text).toContain('Cookies and browser storage are only functional');
  });
});
