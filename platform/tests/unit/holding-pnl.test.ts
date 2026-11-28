import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HoldingPnl } from '@/components/HoldingPnl';

const render = (changeMicro: string, basisMicro: string) =>
  renderToStaticMarkup(createElement(HoldingPnl, { changeMicro, basisMicro }));

describe('a holding’s P/L on the home page', () => {
  it('I60: in percent of what it cost, green when up and red when down', () => {
    const up = render('1500000', '10000000');
    expect(up).toContain('>+15.0%<');
    expect(up).toContain('text-up');
    const down = render('-2500000', '10000000');
    expect(down).toContain('>−25.0%<');
    expect(down).toContain('text-down');
  });

  it('I60: a click shows it in the currency: it is a button saying so', () => {
    const html = render('1500000', '10000000');
    expect(html).toMatch(/^<button type="button"/);
    expect(html).toContain('title="Show the change in \\$"');
    // Above the row's own link, so the click reaches it.
    expect(html).toContain('relative z-10');
  });

  it('I60: a change too small to show is grey and unsigned', () => {
    const html = render('-400', '10000000');
    expect(html).toContain('>0.0%<');
    expect(html).toContain('text-muted');
    expect(html).not.toContain('text-down');
  });

  it('I60: without a cost to compare with, it is in the currency', () => {
    expect(render('2000000', '0')).toContain('>+2.00\u202f\\$<');
  });
});
