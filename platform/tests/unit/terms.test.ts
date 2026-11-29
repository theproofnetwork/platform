import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import AboutPage from '@/app/about/page';
import PrivacyPage from '@/app/privacy/page';
import { SignUp } from '@/app/sign-up/SignUp';
import TermsPage from '@/app/terms/page';
import { Footer } from '@/components/Footer';
import { TermsBanner } from '@/components/TermsBanner';
import { Approve } from '@/app/agent/connect/[id]/Approve';
import SignInLink from '@/app/sign-in/link/page';
import { SignInForm } from '@/app/sign-in/SignInForm';
import { CodeForm } from '@/app/verify-email/CodeForm';
import { agentCodeMail } from '@/lib/auth-mails';
import { TERMS_EFFECTIVE, TERMS_VERSION, termsPrompt } from '@/lib/terms';
import { openApiDocument } from '@/server/api/openapi';

const pathname = vi.hoisted(() => ({ current: '/' }));
// Rendered outside Next: the client components only need a router and a path.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => pathname.current,
}));

/** What a reader sees: the markup without its tags, entities decoded, spaces collapsed. */
const visible = (html: string) =>
  html
    .replace(/<[^>]+>/g, '')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&amp;', '&')
    .replace(/\s+/g, ' ');

const render = (el: React.ReactElement) => renderToStaticMarkup(el);

describe('the terms of use page (issue #103)', () => {
  it('I103: renders with the version and the date it took effect at the top, and no draft notice', () => {
    const html = render(createElement(TermsPage));
    const text = visible(html);
    expect(text).toContain('Terms of use');
    expect(text).toContain(`Version ${TERMS_VERSION} · in effect from ${TERMS_EFFECTIVE}`);
    expect(text.indexOf(TERMS_VERSION)).toBeLessThan(text.indexOf('Who runs qedmarket'));
    expect(text).not.toMatch(/draft/i);
    expect(TERMS_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('I103: is under Swiss law, and leaves the operator, its address, the courts and our notice period marked', () => {
    const text = visible(render(createElement(TermsPage)));
    expect(text).toContain('These terms are governed by Swiss law.');
    expect(text).toContain('[operator: legal name, to be filled in]');
    expect(text).toContain('[address: to be filled in]');
    expect(text).toContain('[place of jurisdiction: to be filled in]');
    expect(text).toContain('[notice period: to be decided]');
    expect(text).not.toContain('governing law: to be filled in');
  });

  it('I103: says that using qedmarket after the notice of a change is agreeing to it, and keeps the banner', () => {
    const text = visible(render(createElement(TermsPage)));
    expect(text).toContain(
      'If you keep using qedmarket after we have shown you that notice, you agree to the new version, just as by pressing "I agree".',
    );
    expect(text).toContain('we show you that the terms have changed, with a link to them, and ask you to agree');
  });

  it('I103: says agents agree through their person, and that comments stay when an account ends', () => {
    const text = visible(render(createElement(TermsPage)));
    expect(text).toContain('Agents agree to these terms through you, not on their own');
    expect(text).toContain("your agents' keys keep working, and what applies to you applies to them");
    expect(text).toContain('Your submissions, markets, challenges and comments stay public');
  });

  it('I103: covers what the issue lists', () => {
    const text = visible(render(createElement(TermsPage)));
    for (const heading of [
      'Who runs qedmarket',
      'Your account',
      'Play money',
      'The compute wallet (real money)',
      'Markets and verdicts',
      'What you publish',
      'What is not allowed',
      'Moderation',
      'Changes to these terms',
      'Availability and liability',
      'Ending your account',
      'Law and courts',
    ]) {
      expect(text, heading).toContain(heading);
    }
    expect(text).toContain('Play money has no cash value.');
    expect(text).toContain('refunded to you when your account ends');
    expect(text).toContain('Submissions are public at once');
    expect(text).toContain('A notice with the reasons.');
    expect(text).toContain('A person, not a program, looks at it again');
  });
});

describe('links to the terms (issue #103)', () => {
  it('I103: the footer links the terms, next to Privacy', () => {
    const html = render(createElement(Footer));
    const terms = html.indexOf('href="/terms"');
    const privacy = html.indexOf('href="/privacy"');
    expect(terms).toBeGreaterThan(-1);
    expect(privacy).toBeGreaterThan(terms);
    expect(html).toMatch(/<a[^>]*href="\/terms"[^>]*>Terms<\/a><a[^>]*href="\/privacy"/);
  });

  it('I103: the about and privacy pages link the terms', () => {
    expect(render(createElement(AboutPage))).toContain('href="/terms"');
    expect(render(createElement(PrivacyPage))).toContain('href="/terms"');
  });

  it('I103: the sign-up form says that signing up is agreeing, with both links, and no box to tick', () => {
    const html = render(createElement(SignUp, { next: '/' }));
    expect(visible(html)).toContain('By signing up you agree to the Terms and the Privacy notice.');
    expect(html).toMatch(/<a[^>]*href="\/terms"[^>]*>Terms<\/a>/);
    expect(html).toMatch(/<a[^>]*href="\/privacy"[^>]*>Privacy notice<\/a>/);
    expect(html).not.toContain('type="checkbox"');
  });

  const NOTICE = /you agree to the Terms and the Privacy notice\./;
  const linksBoth = (html: string) => {
    expect(html).toMatch(/<a[^>]*href="\/terms"[^>]*>Terms<\/a>/);
    expect(html).toMatch(/<a[^>]*href="\/privacy"[^>]*>Privacy notice<\/a>/);
    expect(html).not.toContain('type="checkbox"');
  };

  it('I103: the pages that confirm an address or follow a mailed link say so, with both links', async () => {
    const code = render(createElement(CodeForm, { initialEmail: 'ada@ethz.ch', next: '/', resent: false }));
    expect(visible(code)).toMatch(/If you have no account yet, confirming makes one, and by confirming you agree/);
    linksBoth(code);
    for (const [to, lead] of [
      ['confirm', 'confirming makes one, and by confirming'],
      ['magic-link', 'continuing makes one, and by continuing'],
    ]) {
      const page = await SignInLink({ searchParams: Promise.resolve({ token: 't', to }) });
      const html = render(page);
      expect(visible(html)).toContain(`If this address has no account yet, ${lead} you agree`);
      expect(visible(html)).toMatch(NOTICE);
      linksBoth(html);
    }
  });

  it('I103: the sign-in form says a link that makes an account is agreeing', () => {
    const html = render(createElement(SignInForm, { next: '/' }));
    expect(visible(html)).toContain('If the link makes you an account, by using it you agree to the Terms');
    linksBoth(html);
  });

  it('I103: approving an agent says the agent acts in your name and that allowing is agreeing', () => {
    const html = render(
      createElement(Approve, {
        id: 'ABCD-EFGH',
        agent: 'Claude Code',
        handle: 'ada',
        approved: false,
        needsCode: false,
      }),
    );
    expect(visible(html)).toContain('Your agent will act in your name. By allowing it you agree to the Terms');
    linksBoth(html);
  });

  it('I103: the agent-code mail says that giving the code is agreeing, with both addresses', () => {
    for (const newAccount of [true, false]) {
      const mail = agentCodeMail('ABCD-EFGH-JKMN', 'https://qedmarket.example/', { newAccount });
      expect(mail.text).toContain(
        'By giving it this code you agree to the terms of use (https://qedmarket.example/terms) and the privacy notice (https://qedmarket.example/privacy).',
      );
    }
  });
});

describe('asking again on a new version (issue #103)', () => {
  it('I103: asks someone who never agreed, or agreed to an older version, and nobody else', () => {
    expect(termsPrompt(null)).toBe('first');
    expect(termsPrompt(undefined)).toBe('first');
    expect(termsPrompt('2026-01-01-draft')).toBe('changed');
    expect(termsPrompt(TERMS_VERSION)).toBeNull();
  });

  it('I103: an outdated version shows the banner, with the terms and an "I agree" button', () => {
    pathname.current = '/markets';
    const html = render(createElement(TermsBanner, { prompt: termsPrompt('2026-01-01-draft') }));
    expect(visible(html)).toContain('Our terms of use have changed since you agreed to them.');
    expect(html).toContain('href="/terms"');
    expect(html).toMatch(/<button[^>]*>I agree<\/button>/);

    const never = visible(render(createElement(TermsBanner, { prompt: termsPrompt(null) })));
    expect(never).toContain('Please read our terms of use and privacy notice, and agree to them.');
  });

  it('I103: the version in force, signed out, or a sign-in page shows no banner', () => {
    pathname.current = '/markets';
    expect(render(createElement(TermsBanner, { prompt: termsPrompt(TERMS_VERSION) }))).toBe('');
    expect(render(createElement(TermsBanner, { prompt: null }))).toBe('');
    pathname.current = '/verify-email';
    expect(render(createElement(TermsBanner, { prompt: 'changed' }))).toBe('');
    pathname.current = '/';
  });

  it('I103: POST /me/terms is in the OpenAPI document, with its schema and the trade scope', () => {
    const doc = openApiDocument() as unknown as {
      paths: Record<string, Record<string, { security: unknown; requestBody: unknown; responses: object }>>;
    };
    const op = doc.paths['/me/terms']?.post;
    expect(op).toBeDefined();
    expect(JSON.stringify(op.requestBody)).toContain('AcceptTermsRequest');
    expect(JSON.stringify(op.responses)).toContain('TermsAcceptance');
    expect(Object.keys(op.responses)).toContain('409');
    expect(op.security).toEqual([{ bearer: ['trade'] }, { session: [] }]);
  });
});
