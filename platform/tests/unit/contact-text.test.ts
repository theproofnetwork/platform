import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ContactText } from '@/components/ContactText';
import { CONTACT_EMAIL, NOT_ADMITTED } from '@/lib/contact';

describe('ContactText', () => {
  it('I306-AC1 links the contact address in the sign-up refusal, which says how to apply for access', () => {
    expect(NOT_ADMITTED).toContain('apply for access');
    const html = renderToStaticMarkup(createElement(ContactText, { text: NOT_ADMITTED }));
    expect(html).toContain(`href="mailto:${CONTACT_EMAIL}"`);
    expect(html.split(CONTACT_EMAIL)).toHaveLength(3);
  });

  it('leaves text without the address as it is, escaped', () => {
    const html = renderToStaticMarkup(createElement(ContactText, { text: 'Too many <links>.' }));
    expect(html).toBe('<span>Too many &lt;links&gt;.</span>');
  });
});
