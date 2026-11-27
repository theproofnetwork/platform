import { afterEach, describe, expect, it, vi } from 'vitest';
import { shareHref } from '@/components/ShareDialog';
import { track } from '@/lib/track';
import { elapsedSeconds } from '@/lib/tutorial';

const URL_ = 'https://qedmarket.com/problems/twin-primes';
const TEXT = 'Twin primes solved by 2030?';

describe('shareHref: each service’s share page, prefilled', () => {
  it('posts the question and link on X', () => {
    const u = new URL(shareHref('x', TEXT, URL_));
    expect(u.origin).toBe('https://x.com');
    expect(u.searchParams.get('text')).toBe(TEXT);
    expect(u.searchParams.get('url')).toBe(URL_);
  });

  it('shares the link on LinkedIn, which takes only a URL', () => {
    expect(new URL(shareHref('linkedin', TEXT, URL_)).searchParams.get('url')).toBe(URL_);
  });

  it('sends the question and link in one WhatsApp message', () => {
    expect(new URL(shareHref('whatsapp', TEXT, URL_)).searchParams.get('text')).toBe(`${TEXT} ${URL_}`);
  });

  it('drafts a Bluesky post with the question and link', () => {
    const u = new URL(shareHref('bluesky', TEXT, URL_));
    expect(u.origin + u.pathname).toBe('https://bsky.app/intent/compose');
    expect(u.searchParams.get('text')).toBe(`${TEXT} ${URL_}`);
  });

  it('escapes what could break out of a parameter', () => {
    const u = new URL(shareHref('x', 'a&b=c #d', URL_));
    expect(u.searchParams.get('text')).toBe('a&b=c #d');
    expect([...u.searchParams.keys()]).toEqual(['text', 'url']);
  });
});

describe('track: Umami events', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('does nothing on the server', () => {
    expect(() => track('share_opened')).not.toThrow();
  });

  it('sends the event and its data to the tracker', () => {
    const umami = { track: vi.fn() };
    vi.stubGlobal('window', { umami });
    track('share_sent', { target: 'x' });
    expect(umami.track).toHaveBeenCalledWith('share_sent', { target: 'x' });
  });

  it('waits for the tracker to load, then sends', () => {
    vi.useFakeTimers();
    const w: { umami?: { track: ReturnType<typeof vi.fn> } } = {};
    vi.stubGlobal('window', w);
    track('follow_toggled', { following: true });
    w.umami = { track: vi.fn() };
    vi.advanceTimersByTime(500);
    expect(w.umami.track).toHaveBeenCalledWith('follow_toggled', { following: true });
  });

  it('never throws into the page when the tracker does', () => {
    vi.stubGlobal('window', {
      umami: {
        track: () => {
          throw new Error('blocked');
        },
      },
    });
    expect(() => track('order_placed', { side: 'buy' })).not.toThrow();
  });
});

describe('elapsedSeconds: the tour’s time on screen, for its events', () => {
  it('rounds to whole seconds', () => {
    expect(elapsedSeconds(1_000, 13_600)).toBe(13);
  });

  it('never reports less than 0 or more than an hour', () => {
    expect(elapsedSeconds(5_000, 1_000)).toBe(0);
    expect(elapsedSeconds(0, 86_400_000)).toBe(3600);
  });
});
