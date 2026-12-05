import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  Button,
  Input,
  NativeSelect,
  ScrollArea,
  SegmentedControl,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@/components/ui';

/**
 * Issue #333: the kit's controls are about 40 px tall on a phone, for a thumb, and a scrolling box clips everything
 * inside it. The browser check (`tests/workers/phone-width.test.ts`) needs a served build and runs by hand; these
 * keep the rules in the kit where `npm test` sees them.
 */
describe('the kit on a phone', () => {
  it('I333: boxed buttons are taller on a phone, text buttons stay inline text', () => {
    for (const size of ['block', 'md', 'sm'] as const) {
      expect(renderToStaticMarkup(createElement(Button, { size }, 'Go'))).toContain('max-sm:py-3');
    }
    // `lg` is tall already (the trade box's Trade); `text` is words in a line.
    expect(renderToStaticMarkup(createElement(Button, { size: 'lg' }, 'Go'))).not.toContain('max-sm:py-3');
    expect(renderToStaticMarkup(createElement(Button, { variant: 'quiet' }, 'Go'))).not.toContain('max-sm:py-');
  });

  it('I333: fields, selects, tabs and segmented choices are taller on a phone', () => {
    expect(renderToStaticMarkup(createElement(Input))).toContain('max-sm:py-2.5');
    expect(renderToStaticMarkup(createElement(NativeSelect))).toContain('max-sm:py-2.5');
    const options = [{ value: 'a', label: 'A' }];
    expect(
      renderToStaticMarkup(
        createElement(SegmentedControl, { value: 'a', onValueChange: () => {}, options, 'aria-label': 'x' }),
      ),
    ).toContain('max-sm:py-2.5');
    for (const [variant, rule] of [
      ['folder', 'max-sm:py-3'],
      ['underline', 'max-sm:py-2.5'],
    ] as const) {
      const tabs = createElement(
        Tabs,
        { value: 'a' },
        createElement(TabsList, null, createElement(TabsTrigger, { value: 'a', variant }, 'A')),
      );
      expect(renderToStaticMarkup(tabs)).toContain(rule);
    }
  });

  it('I333: the scrolling box of a ScrollArea is a containing block, so what is placed absolutely inside is clipped', () => {
    // A visually hidden note (`sr-only` is `position: absolute`) in a cell past the right edge of a table used to
    // escape the box, its containing block being the wrapper, and made the whole page scroll sideways (the portfolio).
    const html = renderToStaticMarkup(createElement(ScrollArea, null, 'x'));
    expect(html).toMatch(/<div class="relative overflow-x-auto"[^>]*>x<\/div>/);
  });
});
