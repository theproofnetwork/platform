import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy, newNonce, withPolicyOnRequest, withSecurityHeaders } from '@/server/security-headers';
import { HTML, SCALAR_INTEGRITY, SCALAR_SCRIPT } from '@/server/api/docs-page';

const directive = (csp: string, name: string) =>
  csp
    .split('; ')
    .find((d) => d.startsWith(`${name} `))
    ?.slice(name.length + 1);

describe('the Content-Security-Policy (issue #40)', () => {
  it('I40: allows scripts only from the site or with this request’s nonce', () => {
    const nonce = newNonce();
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(newNonce()).not.toBe(nonce);
    const csp = contentSecurityPolicy(nonce, { analyticsUrl: 'https://analytics.example.org/' });
    expect(directive(csp, 'default-src')).toBe("'self'");
    expect(directive(csp, 'script-src')).toBe(`'self' 'nonce-${nonce}' https://analytics.example.org`);
    expect(directive(csp, 'script-src')).not.toContain('unsafe-inline');
    expect(directive(csp, 'connect-src')).toBe("'self' https://analytics.example.org");
    expect(directive(csp, 'img-src')).toBe(
      "'self' data: https://media.giphy.com https://i.giphy.com https://media.tenor.com",
    );
    expect(directive(csp, 'frame-ancestors')).toBe("'none'");
    expect(directive(csp, 'base-uri')).toBe("'none'");
    expect(directive(csp, 'form-action')).toBe("'self'");
    expect(directive(csp, 'object-src')).toBe("'none'");
  });

  it('I40: leaves out a bad analytics setting, and refuses a nonce that could break the header', () => {
    for (const analyticsUrl of [undefined, '', 'not a url', 'javascript:alert(1)']) {
      expect(directive(contentSecurityPolicy('abc=', { analyticsUrl }), 'script-src')).toBe("'self' 'nonce-abc='");
    }
    expect(() => contentSecurityPolicy("x'; script-src *")).toThrow();
  });

  it('I40: puts the policy on the request, replacing any the client sent', () => {
    const req = new Request('https://site.test/', {
      headers: { 'content-security-policy': "script-src 'nonce-chosen'", 'content-security-policy-report-only': 'x' },
    });
    const passed = withPolicyOnRequest(req, "script-src 'nonce-ours'");
    expect(passed.headers.get('content-security-policy')).toBe("script-src 'nonce-ours'");
    expect(passed.headers.has('content-security-policy-report-only')).toBe(false);
  });

  it('I40: sends every security header, keeping a route’s own policy', () => {
    const res = withSecurityHeaders(new Response('x', { headers: { 'set-cookie': 'a=1' } }), 'default-src ours');
    expect(res.headers.get('content-security-policy')).toBe('default-src ours');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=63072000; includeSubDomains');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('set-cookie')).toBe('a=1');
    const docs = withSecurityHeaders(new Response('x', { headers: { 'content-security-policy': 'docs' } }), 'site');
    expect(docs.headers.get('content-security-policy')).toBe('docs');
  });

  it('I40: loads Scalar on /docs only with its integrity hash', () => {
    expect(HTML).toContain(
      `<script src="${SCALAR_SCRIPT}" integrity="${SCALAR_INTEGRITY}" crossorigin="anonymous"></script>`,
    );
    expect(SCALAR_INTEGRITY).toMatch(/^sha384-[A-Za-z0-9+/]{64}$/);
  });
});
