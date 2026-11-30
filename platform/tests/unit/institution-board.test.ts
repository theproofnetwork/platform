import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import PrivacyPage from '@/app/privacy/page';
import { InstitutionPicker } from '@/app/ranking/InstitutionPicker';
import { institutionBoardPath } from '@/lib/nav';

/** Issue #239: an institution's board on the ranking. */

const picker = (props: Partial<Parameters<typeof InstitutionPicker>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(InstitutionPicker, {
      current: null,
      yours: null,
      institutions: [
        { name: 'ETH Zurich', traders: 3 },
        { name: 'Example University', traders: 2 },
      ],
      sort: null,
      order: null,
      ...props,
    }),
  );

const options = (html: string) => [...html.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)</g)].map((m) => m[2]);

describe('institution boards (#239)', () => {
  it('F-239-AC4: the picker offers everyone, then your institution, then the others, as a plain GET form', () => {
    const html = picker({ yours: 'Example University' });
    expect(options(html)).toEqual(['Everyone', 'Example University (yours, 2)', 'ETH Zurich (3)']);
    expect(html).toContain('action="/ranking"');
    expect(html).toContain('method="get"');
    expect(html).toContain('name="institution"');
  });

  it('F-239-AC4: keeps the sort, and an institution with no board stays chosen', () => {
    const html = picker({ current: 'Nowhere', sort: 'roi', order: 'asc' });
    expect(html).toContain('name="sort" value="roi"');
    expect(html).toContain('name="order" value="asc"');
    expect(options(html)).toContain('Nowhere');
    // No boards and none chosen: no picker.
    expect(picker({ institutions: [] })).toBe('');
  });

  it('F-239-AC4: an institution links to its own board', () => {
    expect(institutionBoardPath('ETH Zurich')).toBe('/ranking?institution=ETH+Zurich');
    expect(institutionBoardPath('A & B')).toBe('/ranking?institution=A+%26+B');
  });

  it('F-239-AC5: the privacy page says the institution is shown only by choice, and what that makes public', () => {
    const text = renderToStaticMarkup(createElement(PrivacyPage))
      .replace(/<[^>]+>/g, '')
      .replace(/&#x27;/g, "'");
    expect(text).toContain('whether you chose to show that institution on the ranking');
    expect(text).toContain('Your institution is shown only if you choose to show it on the ranking');
    expect(text).toContain("lists you on your institution's board, until you turn it off");
  });
});
