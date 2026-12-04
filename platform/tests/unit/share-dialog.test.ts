import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FirstTradeDialog, firstTradeStatement } from '@/app/problems/[slug]/FirstTrade';
import { ShareBody, ShareDialog } from '@/components/ShareDialog';
import type { ShareExtrasProps } from '@/components/ShareExtras';
import { postText, shareHref, sharePlan, systemShareData } from '@/lib/share';

const URL_ = 'https://qedmarket.com/p/twin-primes';
const TEXT = 'Twin primes solved by 2030?';
const extras: ShareExtrasProps = {
  imagePath: '/problems/100/image',
  embedPath: '/embed/problems/100',
  markets: [{ date: '2030-01-01', label: 'by 1 Jan 2030' }],
  title: TEXT,
  fileName: 'qedmarket-P100',
};
const computer = sharePlan({ phone: false, canShare: true });
const phone = sharePlan({ phone: true, canShare: true });

const body = (over: Partial<Parameters<typeof ShareBody>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(ShareBody, { url: URL_, text: TEXT, title: 'Share this problem', extras, plan: computer, ...over }),
  );

/** Where each part starts in the markup. */
const at = (html: string, part: string) => {
  const i = html.indexOf(part);
  expect(i, `"${part}" is in the dialog`).toBeGreaterThanOrEqual(0);
  return i;
};

describe('the share dialog (#383)', () => {
  it('F-383-AC1: the parts come in order: post text, buttons, the link, "Include image", "Show", the embed', () => {
    const html = body();
    const parts = [
      'Post text',
      'https://x.com/intent/post',
      'Bluesky',
      'Copy the link',
      'Include image',
      'Show',
      'Embed in a page',
    ];
    const places = parts.map((p) => at(html, p));
    expect(places).toEqual([...places].sort((a, b) => a - b));
    // X, LinkedIn and Bluesky in that order, before the link to copy.
    expect(at(html, '>X<')).toBeLessThan(at(html, '>LinkedIn<'));
    expect(at(html, '>LinkedIn<')).toBeLessThan(at(html, '>Bluesky<'));
    expect(at(html, '>Bluesky<')).toBeLessThan(at(html, 'Copy the link'));
  });

  it('F-383-AC1: a computer has no WhatsApp and no share sheet; a phone has both, with the other buttons', () => {
    const computerHtml = body();
    expect(computerHtml).not.toContain('WhatsApp');
    expect(computerHtml).not.toContain('>More<');
    const phoneHtml = body({ plan: phone });
    expect(phoneHtml).toContain('href="https://wa.me/?text=');
    expect(at(phoneHtml, '>Bluesky<')).toBeLessThan(at(phoneHtml, '>WhatsApp<'));
    expect(at(phoneHtml, '>WhatsApp<')).toBeLessThan(at(phoneHtml, '>More<'));
    expect(at(phoneHtml, '>More<')).toBeLessThan(at(phoneHtml, 'Copy the link'));
    // A phone whose browser has no share sheet still has WhatsApp.
    const noSheet = body({ plan: sharePlan({ phone: true, canShare: false }) });
    expect(noSheet).toContain('>WhatsApp<');
    expect(noSheet).not.toContain('>More<');
  });

  it('F-383-AC2: the preview is the text that is posted, and the link shown is the link copied', () => {
    const html = body();
    // The post text shows as it goes to Bluesky and WhatsApp: the text, then the link.
    expect(html).toContain(`>${postText(TEXT, URL_)}</p>`);
    expect(new URL(shareHref('bluesky', TEXT, URL_)).searchParams.get('text')).toBe(postText(TEXT, URL_));
    expect(new URL(shareHref('whatsapp', TEXT, URL_)).searchParams.get('text')).toBe(postText(TEXT, URL_));
    // X is given the two parts apart, and writes them in the same order.
    const x = new URL(shareHref('x', TEXT, URL_)).searchParams;
    expect(`${x.get('text')} ${x.get('url')}`).toBe(postText(TEXT, URL_));
    // The link to copy is written out in the field it is copied from.
    expect(html).toMatch(new RegExp(`<pre[^>]*>${URL_}</pre>`));
  });

  it('F-383-AC2: the first-trade screen shows the very text its Copy button copies and X posts', () => {
    const trade = { side: 'yes' as const, title: 'Twin primes', due: '1 Jan 2030', url: URL_ };
    const html = renderToStaticMarkup(createElement(FirstTradeDialog, { trade, onClose: () => {} }));
    const statement = firstTradeStatement(trade);
    expect(html).toMatch(new RegExp(`<pre[^>]*>${postText(statement, URL_).replace(/\?/g, '\\?')}</pre>`));
    expect(new URL(shareHref('x', statement, URL_)).searchParams.get('text')).toBe(statement);
  });

  it('F-383-AC3: with the embed on, its code shows and there is still one image preview', () => {
    const html = body({ embedOn: true });
    // One picture: the image's. The embed has no live frame of its own.
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).not.toContain('<iframe');
    // The code to copy, written out.
    expect(html).toMatch(/&lt;iframe src=&quot;https:\/\/qedmarket\.com\/embed\/problems\/100&quot;/);
    expect(html).toContain('role="switch"');
  });

  it('F-383-AC3: the embed is off until switched on, and the image is shown as it is now', () => {
    const html = body();
    expect(html).not.toContain('&lt;iframe');
    expect(html).toContain('aria-checked="false"');
    expect(html).toMatch(/<img src="\/problems\/100\/image"/);
    expect(html).toContain('Download PNG');
  });

  it('F-383-AC6: "Show" and "Market" sit between the image and the embed switch, whatever the embed is doing', () => {
    const two = {
      ...extras,
      markets: [
        { date: '2030-01-01', label: 'by 1 Jan 2030' },
        { date: '2031-01-01', label: 'by 1 Jan 2031' },
      ],
    };
    // The embed is off: its code isn't there, and the choices are.
    const html = body({ extras: two });
    expect(html).not.toContain('&lt;iframe');
    for (const part of ['Show', 'Market', 'Price over time', 'Price by due date', 'The number', 'Soonest open']) {
      expect(at(html, part), part).toBeGreaterThan(at(html, 'Include image'));
      expect(at(html, part), part).toBeLessThan(at(html, 'Embed in a page'));
    }
    // One market has nothing to choose between: no "Market".
    expect(body()).not.toContain('Market');
    // Show and Market: two choices, for the picture as much as for the embed.
    expect(html.match(/<select/g)).toHaveLength(2);
  });

  it('F-383-AC6: "Axes" is among the choices above the embed switch, not behind it, and the number has none', () => {
    const chart = { view: 'timeline' as const, market: null };
    // The embed is off: its code isn't there, and "Axes" is, between the image and the embed switch.
    const off = body({ shown: chart });
    expect(off).not.toContain('&lt;iframe');
    expect(at(off, 'Axes')).toBeGreaterThan(at(off, 'Include image'));
    expect(at(off, 'Axes')).toBeLessThan(at(off, 'Embed in a page'));
    // With the embed on it is still once, and in the same place.
    const on = body({ shown: chart, embedOn: true });
    expect(on.match(/Axes/g)).toHaveLength(1);
    expect(at(on, 'Axes')).toBeLessThan(at(on, 'Embed in a page'));
    // The number has no axes to label.
    expect(body({ shown: { view: 'number', market: null } })).not.toContain('Axes');
  });

  it('F-383-AC6: the picture, its copy and the embed follow the choices, and the default picture is unchanged', () => {
    const html = body({ shown: { view: 'number', market: '2030-01-01' }, embedOn: true });
    // The picture asked for, one preview, and the download is of that same picture.
    const src = '/problems/100/image?view=number&amp;market=2030-01-01';
    expect(html).toContain(`<img src="${src}"`);
    expect(html).toContain(`href="${src}" download="qedmarket-P100.png"`);
    expect(html.match(/<img /g)).toHaveLength(1);
    // The embed's code is of the same view and market; the number has no axes.
    // (Escaped once for the page and once more as the attribute's own text.)
    expect(html).toContain('/embed/problems/100?view=number&amp;amp;market=2030-01-01');
    expect(html).not.toContain('Axes');
    // The chart views have the axes, which are the embed's alone: the code asks for them when they are ticked.
    const chart = body({ shown: { view: 'timeline', market: null }, embedOn: true });
    expect(chart).toContain('<img src="/problems/100/image?view=timeline"');
    expect(chart).toContain('Axes');
    expect(chart).not.toContain('axes=1');
    const ticked = body({ shown: { view: 'timeline', market: null }, embedOn: true, axesOn: true });
    expect(ticked).toContain('/embed/problems/100?view=timeline&amp;amp;axes=1');
    // The picture is the same with or without them.
    expect(ticked).toContain('<img src="/problems/100/image?view=timeline"');
    // As first shown, the picture is the problem's own, with no query.
    expect(body()).toMatch(/<img src="\/problems\/100\/image"/);
  });

  it('F-383-AC4: ranking and institution pages give a link and a text only: no image, no embed', () => {
    const html = body({ extras: undefined });
    expect(html).toContain('Copy the link');
    expect(html).not.toContain('Include image');
    expect(html).not.toContain('Show');
    expect(html).not.toContain('Embed in a page');
    // Their button, as they render it: only the trigger shows until it is opened.
    const dialog = renderToStaticMarkup(
      createElement(ShareDialog, { url: URL_, text: TEXT, title: 'Share the ranking', boxed: true }),
    );
    expect(dialog).toContain('aria-label="Share the ranking"');
  });

  it('F-383-AC5: the first-trade screen has "Include image" when it has the problem\'s picture, off at first', () => {
    const trade = {
      side: 'no' as const,
      title: 'Twin primes',
      due: '1 Jan 2030',
      url: URL_,
      image: { path: '/problems/100/image', fileName: 'qedmarket-P100' },
    };
    const html = renderToStaticMarkup(createElement(FirstTradeDialog, { trade, onClose: () => {} }));
    expect(html).toContain('Include image');
    expect(html).toContain('aria-checked="false"');
    // Off: no picture is drawn yet.
    expect(html).not.toContain('<img ');
    const without = renderToStaticMarkup(
      createElement(FirstTradeDialog, { trade: { ...trade, image: undefined }, onClose: () => {} }),
    );
    expect(without).not.toContain('Include image');
  });
});

describe('what a phone shares (#383)', () => {
  it('F-383-AC4: the WhatsApp link is wa.me with the post as the text, escaped', () => {
    expect(shareHref('whatsapp', TEXT, URL_)).toBe(`https://wa.me/?text=${encodeURIComponent(`${TEXT} ${URL_}`)}`);
    const u = new URL(shareHref('whatsapp', 'a&b=c #d', URL_));
    expect(u.origin + u.pathname).toBe('https://wa.me/');
    expect([...u.searchParams.keys()]).toEqual(['text']);
    expect(u.searchParams.get('text')).toBe(`a&b=c #d ${URL_}`);
  });

  it('F-383-AC1: WhatsApp is for phones; the share sheet for phones whose browser has one', () => {
    expect(sharePlan({ phone: false, canShare: false })).toEqual({ whatsapp: false, system: false });
    expect(sharePlan({ phone: false, canShare: true })).toEqual({ whatsapp: false, system: false });
    expect(sharePlan({ phone: true, canShare: false })).toEqual({ whatsapp: true, system: false });
    expect(sharePlan({ phone: true, canShare: true })).toEqual({ whatsapp: true, system: true });
  });

  it('F-383-AC5: the share sheet gets the link; with the picture the link is in the text', () => {
    expect(systemShareData({ title: 'T', text: TEXT, url: URL_ })).toEqual({ title: 'T', text: TEXT, url: URL_ });
    const file = new File(['png'], 'qedmarket-P100.png', { type: 'image/png' });
    const withFile = systemShareData({ title: 'T', text: TEXT, url: URL_, file });
    expect(withFile).toEqual({ title: 'T', text: postText(TEXT, URL_), files: [file] });
    expect(withFile.url).toBeUndefined();
  });
});
