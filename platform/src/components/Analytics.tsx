'use client';

import { useEffect } from 'react';
import { analyticsUrl } from '@/lib/analytics';
import { headlineFromDocument, headlineTag } from '@/lib/headline';
import { reportError } from '@/lib/report-error';

const BEFORE_SEND = 'proofexchangeBeforeSend';

type Payload = { url?: string; referrer?: string; [key: string]: unknown };

/**
 * The Umami tracker (the host-wide instance in `~/ops` on ben-docker-1, served
 * at `analytics.<zone>`), which counts page views, client-side navigations
 * included, and their load performance. Cookieless; it never learns who the
 * viewer is.
 *
 * Every hit passes through `analyticsUrl` first (`lib/analytics.ts`). The hook
 * has to exist before the tracker's first page view or that one goes out raw,
 * so it is installed here, and only then is the script added: never as a
 * plain <script> tag in the layout, which could run first.
 *
 * Uncaught errors and unhandled promise rejections in the browser go to the
 * same website as `error` events (`lib/report-error.ts`).
 */
export function Analytics({ src, websiteId, domain }: { src: string; websiteId: string; domain: string }) {
  useEffect(() => {
    const onError = (e: ErrorEvent) => reportError(e.error ?? e.message, 'error');
    const onRejection = (e: PromiseRejectionEvent) => reportError(e.reason, 'rejection');
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, []);

  useEffect(() => {
    const w = window as unknown as Record<string, unknown>;
    w[BEFORE_SEND] = (_type: string, payload: Payload) => {
      const origin = window.location.origin;
      return {
        ...payload,
        url: payload.url && analyticsUrl(payload.url, origin),
        referrer: payload.referrer && analyticsUrl(payload.referrer, origin),
      };
    };
    if (document.querySelector('script[data-website-id]')) return;
    const script = document.createElement('script');
    script.defer = true;
    script.src = src;
    script.dataset.websiteId = websiteId;
    script.dataset.beforeSend = BEFORE_SEND;
    // Only the production host counts: a dev build with the same settings
    // loads the script and records nothing.
    script.dataset.domains = domain;
    script.dataset.excludeHash = 'true';
    // The home page's headline arm (#171): every hit tagged with it, to compare bounce rates by tag.
    const arm = headlineFromDocument(document.cookie);
    if (arm) script.dataset.tag = headlineTag(arm);
    // Core Web Vitals, one hit per page view, through the same before-send
    // hook. Needs Umami 3.1 or later.
    script.dataset.performance = 'true';
    document.head.appendChild(script);
  }, [src, websiteId, domain]);
  return null;
}
