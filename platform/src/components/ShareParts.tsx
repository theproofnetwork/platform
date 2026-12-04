'use client';

import { Share } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ImageOptions } from '@/lib/embed';
import { postText, sharePlan, systemShareData, type SharePlan } from '@/lib/share';
import { track } from '@/lib/track';
import { EmbedBuilder, ImageActions, type ShareExtrasProps } from './ShareExtras';
import { Button, Checkbox, Switch } from './ui';

/** The parts of the share dialog (#383) that its first-trade twin shares. The dialog puts them in order. */

const never = () => () => {};

/**
 * What this browser adds to the share buttons (`sharePlan`): known only in the browser, so the server draws the
 * dialog without them and the browser adds them.
 */
export function useSharePlan(): SharePlan {
  const phone = useSyncExternalStore(
    never,
    () => window.matchMedia('(pointer: coarse)').matches,
    () => false,
  );
  const canShare = useSyncExternalStore(
    never,
    () => typeof navigator.share === 'function',
    () => false,
  );
  return sharePlan({ phone, canShare });
}

/** The text that will be posted, before it is: the dialog's own words, then the link, as the services are given them. */
export function PostPreview({ text, url }: { text: string; url: string }) {
  return (
    <div className="mb-4">
      <div className="mb-1 font-sans text-[13px] text-muted">Post text</div>
      <p className="border-l-2 border-rule pl-3 break-words text-subtle">{postText(text, url)}</p>
    </div>
  );
}

/**
 * The phone's own share sheet (the Web Share API): every app on the phone. With the picture included it hands the
 * sheet the PNG, read ahead of the tap: Safari lets the sheet open only from the tap itself, and waiting for the file
 * there would lose that.
 */
export function SystemShareButton({
  title,
  text,
  url,
  image,
  variant,
}: {
  title: string;
  text: string;
  url: string;
  /** The picture to send along (a path on this site, and its file's name without `.png`), or `null`. */
  image: { path: string; fileName: string } | null;
  variant?: string;
}) {
  const [loaded, setLoaded] = useState<{ path: string; file: File } | null>(null);
  const path = image?.path;
  const fileName = image?.fileName;
  useEffect(() => {
    if (!path || !fileName) return;
    let live = true;
    fetch(path)
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error(String(res.status)))))
      .then((blob) => live && setLoaded({ path, file: new File([blob], `${fileName}.png`, { type: 'image/png' }) }))
      .catch(() => live && setLoaded(null));
    return () => {
      live = false;
    };
  }, [path, fileName]);
  // Only the file of the picture asked for now.
  const file = path && loaded?.path === path ? loaded.file : null;

  async function share() {
    // Not every phone sends files: ask first, and send the link alone where it can't.
    const sendable = file && navigator.canShare?.({ files: [file] }) ? file : null;
    try {
      await navigator.share(systemShareData({ title, text, url, file: sendable }));
      track('share_sent', { target: sendable ? 'system_image' : 'system', ...(variant ? { variant } : {}) });
    } catch {
      // The sheet was closed without sending, or the browser refused it: nothing was shared.
    }
  }

  return (
    <Button
      type="button"
      size="md"
      variant="subtle"
      className="inline-flex items-center justify-center gap-2"
      onClick={share}
    >
      <Share aria-hidden="true" strokeWidth={1.75} className="size-4" />
      More
    </Button>
  );
}

/**
 * "Include image": the picture a link to the problem shows, drawn here as it is now, with the ways to take it:
 * copy it to paste into a post, or download it (and, on a phone, the share sheet sends it, `SystemShareButton`).
 * Counted as `share_opened` with `target: 'image'` when it is switched on, never the problem.
 */
export function IncludeImage({
  imagePath,
  fileName,
  alt,
  checked,
  onCheckedChange,
  variant,
}: Pick<ShareExtrasProps, 'imagePath' | 'fileName'> & {
  /** What the picture says, for a screen reader: the question. */
  alt: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  variant?: string;
}) {
  return (
    <div>
      <Checkbox
        checked={checked}
        onCheckedChange={(on) => {
          onCheckedChange(on);
          if (on) track('share_opened', { target: 'image', ...(variant ? { variant } : {}) });
        }}
      >
        Include image
      </Checkbox>
      {checked && (
        <div className="mt-2 flex flex-col gap-2">
          {/* The link preview as the server draws it (1200 by 630): its box is kept while it loads. */}
          {/* eslint-disable-next-line @next/next/no-img-element -- a generated PNG, shown as it is */}
          <img
            src={imagePath}
            alt={alt}
            width={1200}
            height={630}
            decoding="async"
            className="block aspect-[1200/630] h-auto w-full border border-rule bg-highlight"
          />
          <ImageActions imagePath={imagePath} fileName={fileName} variant={variant} />
        </div>
      )}
    </div>
  );
}

/**
 * "Embed": a switch that shows the options and the `<iframe>` to copy (#220). Only the code and what shapes it show:
 * no picture of the embed, so the dialog has one preview, the image's. Counted as `share_opened` with
 * `target: 'embed'` when it is switched on.
 */
export function EmbedToggle({
  origin,
  extras,
  image,
  axes,
  defaultOn = false,
}: {
  origin: string;
  extras: ShareExtrasProps;
  /** What "Show" and "Market" chose, which the code follows. */
  image: ImageOptions;
  /** What "Axes" chose, which the code follows. */
  axes: boolean;
  /** Switched on from the start: for a test, since a person switches it on. */
  defaultOn?: boolean;
}) {
  const [on, setOn] = useState(defaultOn);
  return (
    <div>
      <Switch
        checked={on}
        onCheckedChange={(v) => {
          setOn(v);
          if (v) track('share_opened', { target: 'embed' });
        }}
      >
        Embed in a page <span className="text-muted">(iframe)</span>
      </Switch>
      {on && (
        <div className="mt-2">
          <EmbedBuilder origin={origin} embedPath={extras.embedPath} title={extras.title} image={image} axes={axes} />
        </div>
      )}
    </div>
  );
}
