'use client';

import { Share } from 'lucide-react';
import { useState } from 'react';
import { Button, CopyField, Dialog, DialogContent, DialogTitle, DialogTrigger, cn } from './ui';
import { EmbedToggle, IncludeImage, PostPreview, SystemShareButton, useSharePlan } from './ShareParts';
import { ShareOptions, type ShareExtrasProps } from './ShareExtras';
import { DEFAULT_EMBED, DEFAULT_IMAGE, imageQuery, type ImageOptions } from '@/lib/embed';
import { shareHref, SOCIAL_SERVICES, type SharePlan, type ShareService } from '@/lib/share';
import { track } from '@/lib/track';

// Still imported from here by its callers and tests.
export { shareHref };
export type { ShareService };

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
  whatsapp: {
    name: 'WhatsApp',
    className: 'bg-[#128c7e] text-white',
    path: 'M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z',
  },
} as const;

/**
 * Each service's share link, as a `Button` in the service's own colours and mark. Plain links: no script
 * of theirs is loaded, and nothing is posted until the person does it there. Counted as `share_sent`,
 * with `variant` when given (the first-trade screen's, #171). `children` are more buttons in the same grid
 * (the phone's share sheet, #383).
 */
export function ShareButtons({
  text,
  url,
  services = SOCIAL_SERVICES,
  variant,
  className,
  children,
}: {
  text: string;
  url: string;
  services?: ShareService[];
  variant?: string;
  className?: string;
  children?: React.ReactNode;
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
      {children}
    </div>
  );
}

/**
 * What the share dialog holds, top to bottom (#383): the post text, the buttons (X, LinkedIn, Bluesky; on a phone
 * WhatsApp and the share sheet too, `plan`), the link to copy, then, for a problem (`extras`, #220), "Include
 * image", "Show" and "Market" (what the picture and the embed are of), and a switch for the embed. Each shows the text
 * that goes (the post, the link, the code) before it does.
 */
export function ShareBody({
  url,
  text,
  title,
  extras,
  plan,
  embedOn = false,
  shown = DEFAULT_IMAGE,
  axesOn,
}: {
  url: string;
  text: string;
  title: string;
  extras?: ShareExtrasProps;
  plan: SharePlan;
  /** The embed switched on from the start: for a test, since a person switches it on. */
  embedOn?: boolean;
  /** "Show" and "Market" as first chosen: for a test, since a person chooses them. */
  shown?: ImageOptions;
  /** "Axes" ticked from the start: for a test, since a person ticks it. */
  axesOn?: boolean;
}) {
  // On at first: it is the picture a link to the problem shows anyway.
  const [image, setImage] = useState(true);
  // "Show" and "Market": the picture is of them, and so is the embed.
  const [options, setOptions] = useState<ImageOptions>(shown);
  // "Axes": the embed's alone, but chosen with them, outside its switch.
  const [axes, setAxes] = useState(axesOn ?? DEFAULT_EMBED.axes);
  const imagePath = extras ? `${extras.imagePath}${imageQuery(options)}` : '';
  const services: ShareService[] = plan.whatsapp ? [...SOCIAL_SERVICES, 'whatsapp'] : SOCIAL_SERVICES;
  return (
    <>
      <PostPreview text={text} url={url} />
      <ShareButtons text={text} url={url} services={services}>
        {plan.system && (
          <SystemShareButton
            title={title}
            text={text}
            url={url}
            image={extras && image ? { path: imagePath, fileName: extras.fileName } : null}
          />
        )}
      </ShareButtons>
      <div className="mt-5 mb-1 font-sans text-[13px] text-muted">Copy the link</div>
      <CopyField value={url} onCopied={() => track('share_copied', { target: 'link' })} />
      {extras && (
        <>
          <div className="mt-5">
            <IncludeImage
              imagePath={imagePath}
              fileName={extras.fileName}
              alt={extras.title}
              checked={image}
              onCheckedChange={setImage}
            />
          </div>
          <div className="mt-4">
            <ShareOptions
              options={options}
              onChange={setOptions}
              markets={extras.markets}
              axes={axes}
              onAxesChange={setAxes}
            />
          </div>
          <div className="mt-4">
            <EmbedToggle origin={new URL(url).origin} extras={extras} image={options} axes={axes} defaultOn={embedOn} />
          </div>
        </>
      )}
    </>
  );
}

/**
 * Share a page: a button that opens a dialog with the post text and the buttons for X, LinkedIn and Bluesky (and on
 * a phone WhatsApp and its share sheet), each in its own colours and mark, then the link to copy. Each
 * service's button is a plain link to its share page: no script of theirs
 * is loaded, and nothing is posted until the person does it there. Counted
 * as `share_opened`, `share_sent` and `share_copied`, never with the link.
 *
 * `extras` (a problem's, #220) adds "Include image" (its picture to copy or download) and the embed: an `<iframe>` to
 * paste into a page. The ranking and institution pages give none: the link and its text only.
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
  const plan = useSharePlan();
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
        <DialogTitle className="mb-3 font-serif text-lg font-normal">{title}</DialogTitle>
        <ShareBody url={url} text={text} title={title} extras={extras} plan={plan} />
      </DialogContent>
    </Dialog>
  );
}
