import { describe, expect, it } from 'vitest';
import { describeMaker, type MakerPhase } from '@/lib/maker-state';
import { makerInfo, marketHasBook, QUOTING, toBookView, type BookJson } from '@/lib/book-view';

/** Issue #219: what the page says about the maker's book, and how the depth's JSON becomes what the view draws. */

describe('F-219-maker-state: the maker’s state in plain words', () => {
  it('says the maker quotes the whole book, and why it does with fading off and on', () => {
    const off = describeMaker({ mode: 'off', phase: 'quoting', withdrawn: 0 });
    const auto = describeMaker({ mode: 'auto', phase: 'quoting', withdrawn: 0 });
    expect(off.text).toBe('Maker quotes the whole book');
    expect(off.tone).toBe('ok');
    expect(off.reason).toMatch(/fading is off/i);
    expect(auto.text).toBe(off.text);
    expect(auto.reason).not.toBe(off.reason);
  });

  it('says it has stepped back, with how many levels, and that it is coming back', () => {
    const out = describeMaker({ phase: 'stepped_back', withdrawn: 7 });
    expect(out.text).toBe('Maker has stepped back (7 levels)');
    expect(out.tone).toBe('quiet');
    expect(describeMaker({ phase: 'stepped_back', withdrawn: 1 }).text).toBe('Maker has stepped back (1 level)');
    expect(describeMaker({ phase: 'stepped_back', withdrawn: 0 }).text).toBe('Maker has stepped back');
    const back = describeMaker({ phase: 'returning', withdrawn: 0 });
    expect(back.text).toBe('Maker is coming back');
    expect(back.tone).toBe('busy');
  });

  it('every phase has a short text and a reason in plain words', () => {
    for (const phase of ['quoting', 'stepped_back', 'returning'] as MakerPhase[]) {
      const { text, reason } = describeMaker({ phase, withdrawn: 2 });
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThan(60);
      expect(reason.length).toBeGreaterThan(20);
    }
  });
});

describe('F-219-book-view: the depth as the page reads it', () => {
  const json: BookJson = {
    marketId: '5b5c7e1a-6b27-4e43-9c0a-2f0c9a7f6f10',
    hasBook: true,
    asks: [{ level: 51, makerMicro: '5771550', othersMicro: '2000000', ownMicro: '0' }],
    bids: [{ level: 50, makerMicro: '4000000', othersMicro: '0', ownMicro: '1500000' }],
  };

  it('turns the shares into integers and shows the maker as quoting until the fade reports something else', () => {
    const view = toBookView(json);
    expect(view.depth.asks[0]).toEqual({ level: 51, makerMicro: 5771550n, othersMicro: 2000000n, ownMicro: 0n });
    expect(view.depth.bids[0].ownMicro).toBe(1500000n);
    expect(makerInfo(undefined)).toEqual(QUOTING);
    expect(makerInfo({ state: 'whole', since: null, reason: null })).toEqual(QUOTING);
    expect(makerInfo({ state: 'faded', since: '2026-12-04T10:00:00Z', reason: 'real_depth' }).phase).toBe(
      'stepped_back',
    );
    expect(makerInfo({ state: 'layered', since: '2026-12-04T10:00:00Z', reason: 'reanchored' }).phase).toBe(
      'returning',
    );
  });

  it('a market has a book when the API says so, or by its maker when an older answer does not', () => {
    expect(marketHasBook({ hasBook: true })).toBe(true);
    expect(marketHasBook({ hasBook: false, maker: 'book' })).toBe(false);
    expect(marketHasBook({ maker: 'book' })).toBe(true);
    expect(marketHasBook({ maker: 'lmsr' })).toBe(false);
  });
});
