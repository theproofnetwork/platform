import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOGO_USER_AGENT,
  LOGO_CONTENT_SECURITY_POLICY,
  logoEtag,
  logoHeaders,
  logoUserAgent,
  reportLogoHref,
} from '@/lib/institution-logo';
import { institutionLogoPath, markFor } from '@/lib/institution-mark';

/** What an icon is served with, what the fetcher calls itself, and the link to have an icon removed. */

describe('the User-Agent of the icon fetcher', () => {
  it('I-icon-66: a product token in the form crawlers use by default, no address and no link', () => {
    expect(DEFAULT_LOGO_USER_AGENT).toBe('Mozilla/5.0 (compatible; qedmarket-logo-cache/1.0)');
    expect(DEFAULT_LOGO_USER_AGENT).not.toMatch(/@|https?:|\+/);
    for (const unset of [undefined, null, '', '   ']) expect(logoUserAgent(unset)).toBe(DEFAULT_LOGO_USER_AGENT);
  });

  it('I-icon-67: LOGO_FETCH_USER_AGENT replaces it when it is printable ASCII and not absurdly long', () => {
    expect(logoUserAgent('  qedmarket-logo-cache/2.0 (ops@qedmarket.com)  ')).toBe(
      'qedmarket-logo-cache/2.0 (ops@qedmarket.com)',
    );
    expect(logoUserAgent('x'.repeat(200))).toBe('x'.repeat(200));
    expect(logoUserAgent('x'.repeat(201))).toBe(DEFAULT_LOGO_USER_AGENT);
    expect(logoUserAgent('bot\r\nX-Injected: 1')).toBe(DEFAULT_LOGO_USER_AGENT);
    expect(logoUserAgent('boté')).toBe(DEFAULT_LOGO_USER_AGENT);
  });
});

describe('the headers an icon is served with', () => {
  const etag = logoEtag(new Date('2026-03-04T05:06:07Z'), 1234);
  const headers = logoHeaders('image/png', 1234, etag);

  it('I-icon-68: its own type, nosniff, no script or load under any policy, no use from another origin', () => {
    expect(headers.get('content-type')).toBe('image/png');
    expect(headers.get('content-length')).toBe('1234');
    expect(headers.get('x-content-type-options')).toBe('nosniff');
    expect(headers.get('content-security-policy')).toBe(LOGO_CONTENT_SECURITY_POLICY);
    expect(LOGO_CONTENT_SECURITY_POLICY).toContain("default-src 'none'");
    expect(LOGO_CONTENT_SECURITY_POLICY).toContain('sandbox');
    expect(headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(headers.get('content-disposition')).toBe('inline');
  });

  it('I-icon-69: a day in any cache, a week more while refreshed, and an ETag that changes when the icon does', () => {
    expect(headers.get('cache-control')).toBe('public, max-age=86400, stale-while-revalidate=604800');
    expect(headers.get('etag')).toBe(etag);
    expect(etag).toMatch(/^"[0-9a-z]+-[0-9a-z]+"$/);
    expect(logoEtag(new Date('2026-03-04T05:06:07Z'), 1234)).toBe(etag);
    expect(logoEtag(new Date('2026-03-04T05:06:08Z'), 1234)).not.toBe(etag);
    expect(logoEtag(new Date('2026-03-04T05:06:07Z'), 1235)).not.toBe(etag);
  });
});

describe('the link to have an icon removed', () => {
  it('I-icon-70: the contact address with the institution and the domain in the subject', () => {
    const href = reportLogoHref('hello@qedmarket.com', 'Example University', 'example.edu');
    expect(href).toBe('mailto:hello@qedmarket.com?subject=Icon%20of%20Example%20University%20(example.edu)');
    // Characters that would end the subject early or add a header are encoded.
    const tricky = reportLogoHref('hello@qedmarket.com', 'A&B, Inc.\r\nBcc: x@y.z', 'example.edu');
    expect(tricky).not.toMatch(/[\r\n]/);
    expect(tricky.split('?')).toHaveLength(2);
    expect(tricky).not.toContain('&B');
  });
});

describe('where the page asks for the icon', () => {
  it('I-icon-71: an institution with an icon shows our own address for it, others the monogram', () => {
    expect(institutionLogoPath('Example University')).toBe('/institutions/Example%20University/logo');
    expect(markFor('Example University', new Set(['Example University']))).toEqual({
      kind: 'image',
      src: '/institutions/Example%20University/logo',
    });
    expect(markFor('Example University', new Set(['Other']))).toMatchObject({ kind: 'monogram' });
    expect(markFor('Example University')).toMatchObject({ kind: 'monogram' });
  });
});
