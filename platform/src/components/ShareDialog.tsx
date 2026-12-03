'use client';

import { Share } from 'lucide-react';
import { Button, CopyField, Dialog, DialogContent, DialogTitle, DialogTrigger, cn } from './ui';
import { EmbedBuilder, ImageActions, type ShareExtrasProps } from './ShareExtras';
import { track } from '@/lib/track';

/** The marks are Simple Icons' (CC0), drawn in `currentColor` on a 24-unit square. */
const SERVICES = {
  x: {
    name: 'X',
    // The services' own colours, each dark enough for white text.
    className: 'bg-black text-white',
    path: 'M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z',
  },
  linkedin: {
    name: 'LinkedIn',
    className: 'bg-[#0a66c2] text-white',
    path: 'M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433c-1.144 0-2.063-.926-2.063-2.065 0-1.138.92-2.063 2.063-2.063 1.14 0 2.064.925 2.064 2.063 0 1.139-.925 2.065-2.064 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z',
  },
  bluesky: {
    name: 'Bluesky',
    className: 'bg-[#0070e0] text-white',
    path: 'M12 10.8c-1.087-2.114-4.046-6.053-6.798-7.995C2.566.944 1.561 1.266.902 1.565.139 1.908 0 3.08 0 3.768c0 .69.378 5.65.624 6.479.815 2.736 3.713 3.66 6.383 3.364.136-.02.275-.039.415-.056-.138.022-.276.04-.415.056-3.912.58-7.387 2.005-2.83 7.078 5.013 5.19 6.87-1.113 7.823-4.308.953 3.195 2.05 9.271 7.733 4.308 4.267-4.308 1.172-6.498-2.74-7.078a8.741 8.741 0 0 1-.415-.056c.14.017.279.036.415.056 2.67.297 5.568-.628 6.383-3.364.246-.828.624-5.79.624-6.478 0-.69-.139-1.861-.902-2.206-.659-.298-1.664-.62-4.3 1.24C16.046 4.748 13.087 8.687 12 10.8Z',
  },
} as const;

export type ShareService = keyof typeof SERVICES;

/**
 * Each service's share page, prefilled with `text` and `url` (LinkedIn takes
 * only the URL and shows its preview). Only services with such a page are
 * here: one that would need the person to paste the link is the copy field.
 */
export function shareHref(service: ShareService, text: string, url: string): string {
  const q = encodeURIComponent;
  switch (service) {
    case 'x':
      return `https://x.com/intent/post?text=${q(text)}&url=${q(url)}`;
    case 'linkedin':
      return `https://www.linkedin.com/sharing/share-offsite/?url=${q(url)}`;
    case 'bluesky':
      return `https://bsky.app/intent/compose?text=${q(`${text} ${url}`)}`;
  }
}

/**
 * Each service's share link, as a `Button` in the service's own colours and mark. Plain links: no script
 * of theirs is loaded, and nothing is posted until the person does it there. Counted as `share_sent`,
 * with `variant` when given (the first-trade screen's, #171).
 */
export function ShareButtons({
  text,
  url,
  services = Object.keys(SERVICES) as ShareService[],
  variant,
  className,
}: {
  text: string;
  url: string;
  services?: ShareService[];
  variant?: string;
  className?: string;
}) {
  return (
    <div className={cn('grid grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] gap-2', className)}>
      {services.map((service) => {
        const s = SERVICES[service];
        return (
          <Button
            key={service}
            asChild
            size="md"
            className={cn('inline-flex items-center justify-center gap-2 hover:opacity-90', s.className)}
          >
            <a
              href={shareHref(service, text, url)}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => track('share_sent', variant ? { target: service, variant } : { target: service })}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true" className="size-4 fill-current">
                <path d={s.path} />
              </svg>
              {s.name}
            </a>
          </Button>
        );
      })}
    </div>
  );
}

/**
 * Share a page: a button that opens a dialog with X, LinkedIn and Bluesky,
 * each in its own colours and mark, then the link to copy. Each
 * service's button is a plain link to its share page: no script of theirs
 * is loaded, and nothing is posted until the person does it there. Counted
 * as `share_opened`, `share_sent` and `share_copied`, never with the link.
 *
 * `extras` (a problem's, #220) adds its image to copy or download, and the embed: an `<iframe>` to paste into a page.
 */
export function ShareDialog({
  url,
  text,
  title = 'Share',
  boxed = false,
  extras,
}: {
  url: string;
  text: string;
  title?: string;
  /** A framed icon button (a problem's header, issue #77) instead of the quiet "share" link. */
  boxed?: boolean;
  extras?: ShareExtrasProps;
}) {
  return (
    <Dialog onOpenChange={(open) => open && track('share_opened')}>
      <DialogTrigger asChild>
        {boxed ? (
          <Button variant="subtle" size="sm" aria-label={title} title={title} className="px-1.5">
            <Share aria-hidden="true" strokeWidth={1.75} className="size-4" />
          </Button>
        ) : (
          <Button variant="quiet">
            <Share aria-hidden="true" strokeWidth={1.75} className="mr-1 inline-block size-3.5 -translate-y-px" />
            share
          </Button>
        )}
      </DialogTrigger>
      <DialogContent>
        <DialogTitle className="mb-1 font-serif text-lg font-normal">{title}</DialogTitle>
        <p className="mb-4 text-muted">{text}</p>
        <ShareButtons text={text} url={url} />
        <div className="mt-5 mb-1 font-sans text-[13px] text-muted">Or copy the link</div>
        <CopyField value={url} onCopied={() => track('share_copied', { target: 'link' })} />
        {extras && (
          <>
            <div className="mt-5 mb-1.5 font-sans text-[13px] text-muted">Or take the picture</div>
            <ImageActions imagePath={extras.imagePath} fileName={extras.fileName} />
            <details
              className="mt-5"
              onToggle={(e) => e.currentTarget.open && track('share_opened', { target: 'embed' })}
            >
              <summary className="cursor-pointer font-sans text-[13px] text-muted hover:text-ink">
                Or embed it in a page
              </summary>
              <div className="mt-3">
                <EmbedBuilder
                  origin={new URL(url).origin}
                  embedPath={extras.embedPath}
                  markets={extras.markets}
                  title={extras.title}
                />
              </div>
            </details>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
