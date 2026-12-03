import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HOLDERS_SHOWN, HoldersTable, type HoldersJson } from '@/app/problems/[slug]/Holders';

/** Issue #217: the problem page's Holders section. */

const holder = (handle: string, over: Partial<HoldersJson['items'][number]> = {}): HoldersJson['items'][number] => ({
  handle,
  displayName: handle,
  isBot: false,
  official: false,
  url: `http://test.local/u/${handle}`,
  positions: [{ outcome: 'yes', sharesMicro: '12345678' }],
  profitMicro: null,
  ...over,
});

const render = (data: Partial<HoldersJson> & Pick<HoldersJson, 'items'>) =>
  renderToStaticMarkup(
    createElement(HoldersTable, {
      data: { status: 'open', resolvedOutcome: null, total: data.items.length, ...data },
    }),
  );

describe('the Holders table (#217)', () => {
  it('F-217-AC10: while the market trades it names each account and its shares on each side, with no profit column', () => {
    const html = render({
      items: [
        holder('bob'),
        holder('dave', {
          positions: [
            { outcome: 'yes', sharesMicro: '3500000' },
            { outcome: 'no', sharesMicro: '2000000' },
          ],
        }),
      ],
    });
    expect(html).toContain('href="/u/bob"');
    expect(html).toContain('@bob');
    // Truncated to two decimals, as a profile shows shares; the side after it.
    expect(html).toMatch(/12\.34 <span class="text-up">YES<\/span>/);
    expect(html).toMatch(/3\.5 <span class="text-up">YES<\/span>.*2 <span class="text-down">NO<\/span>/);
    expect(html).toContain('>Holds<');
    expect(html).not.toContain('>Made<');
    expect(html).toContain('Once it resolves');
  });

  it('F-217-AC11: once resolved it says what each held when it resolved and what it made, a loss in red, one that sold out too', () => {
    const html = render({
      status: 'resolved',
      resolvedOutcome: 'yes',
      items: [
        holder('bob', { profitMicro: '14000000' }),
        holder('erin', { positions: [], profitMicro: '650000' }),
        holder('dave', { positions: [{ outcome: 'no', sharesMicro: '15000000' }], profitMicro: '-3300000' }),
      ],
    });
    expect(html).toContain('>Held when it resolved<');
    expect(html).toContain('>Made<');
    expect(html).toMatch(/text-up">\+14\s/);
    expect(html).toMatch(/text-down">−3\.3\s/);
    expect(html).toContain('sold out');
  });

  it('F-217-AC12: an agent’s account is marked, the platform’s own account has its tick', () => {
    const html = render({ items: [holder('helper-bot', { isBot: true }), holder('qedmarket', { official: true })] });
    expect(html).toContain('agent');
    expect(html).toContain('aria-label="official account"');
  });

  it('F-217-AC13: only the first few are shown, with a button for the rest, and a note when the list was cut', () => {
    const items = Array.from({ length: HOLDERS_SHOWN + 5 }, (_, i) => holder(`trader-${String(i).padStart(2, '0')}`));
    const html = render({ items, total: 400 });
    expect(html.match(/href="\/u\//g)).toHaveLength(HOLDERS_SHOWN);
    expect(html).toContain(`Show all ${HOLDERS_SHOWN + 5}`);
    expect(html).toContain(`The first ${HOLDERS_SHOWN + 5} of 400.`);
  });

  it('F-217-AC14: an empty list says nobody holds it, a voided one says so', () => {
    expect(render({ items: [] })).toContain('Nobody holds it yet.');
    expect(render({ status: 'voided', items: [] })).toContain('Voided: nobody holds it.');
  });
});
