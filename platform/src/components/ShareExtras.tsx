'use client';

import { Download, ImageIcon } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  DEFAULT_EMBED,
  embedQuery,
  embedSize,
  embedSnippet,
  EMBED_VIEWS,
  EMBED_VIEW_LABELS,
  type EmbedOptions,
  type EmbedView,
} from '@/lib/embed';
import { track } from '@/lib/track';
import { Button, Checkbox, CopyField, NativeSelect } from './ui';

/** What the share dialog of a problem offers besides the link (#220). */
export interface ShareExtrasProps {
  /** The problem's image, a path on this site (`/problems/<n>/image`): the link preview. */
  imagePath: string;
  /** The embed page, a path on this site (`/embed/problems/<n>`). */
  embedPath: string;
  /** The problem's markets, the soonest due first: the date `market=` takes, and what to call it. */
  markets: { date: string; label: string }[];
  /** What the embed's frame is called, for a screen reader: the question. */
  title: string;
  /** The file's name, without `.png`. */
  fileName: string;
}

/** Whether this browser can put a picture on the clipboard (Chrome, Safari, Firefox 127 and later). */
function canCopyImage(): boolean {
  return typeof ClipboardItem !== 'undefined' && typeof navigator !== 'undefined' && !!navigator.clipboard?.write;
}

/**
 * The problem's image to take away: copied to the clipboard, to paste into a post or a slide, or downloaded as a PNG.
 * It is the same picture as the link preview, with the question, the price and the chart, so what is pasted is what
 * a pasted link would have shown. Counted as `share_copied` with `target: 'image'`, never the problem.
 */
export function ImageActions({ imagePath, fileName }: Pick<ShareExtrasProps, 'imagePath' | 'fileName'>) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  // Known only in the browser: the server draws the dialog without the button, and the browser adds it.
  const supported = useSyncExternalStore(
    () => () => {},
    canCopyImage,
    () => false,
  );
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    let ok = true;
    try {
      // The picture is handed over as a promise: Safari only lets the clipboard be written to from the click itself.
      const png = fetch(imagePath).then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return res.blob();
      });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    } catch {
      ok = false;
    }
    if (ok) track('share_copied', { target: 'image' });
    clearTimeout(timer.current);
    setState(ok ? 'copied' : 'failed');
    timer.current = setTimeout(() => setState('idle'), ok ? 1500 : 4000);
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {supported && (
        <Button type="button" variant="subtle" size="sm" onClick={copy}>
          <ImageIcon aria-hidden="true" className="mr-1.5 inline-block size-3.5 -translate-y-px" />
          Copy image
        </Button>
      )}
      <Button asChild variant="subtle" size="sm">
        <a
          href={imagePath}
          download={`${fileName}.png`}
          onClick={() => track('share_copied', { target: 'image_file' })}
        >
          <Download aria-hidden="true" className="mr-1.5 inline-block size-3.5 -translate-y-px" />
          Download PNG
        </a>
      </Button>
      <span role="status" className="font-sans text-[13px] text-muted">
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Could not copy: download it instead' : ''}
      </span>
    </div>
  );
}

/**
 * The embed: what to show, a live preview of it, and the `<iframe>` to copy. The view, the market and the axes change
 * the preview as they are chosen. The page it frames is read-only and takes no sign-in (`/embed`).
 */
export function EmbedBuilder({
  origin,
  embedPath,
  markets,
  title,
}: { origin: string } & Pick<ShareExtrasProps, 'embedPath' | 'markets' | 'title'>) {
  const [options, setOptions] = useState<EmbedOptions>(DEFAULT_EMBED);
  const set = (patch: Partial<EmbedOptions>) => setOptions((o) => ({ ...o, ...patch }));
  const query = embedQuery(options);
  const { height } = embedSize(options);
  const src = `${origin}${embedPath}${query}`;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 font-sans text-[13px] text-muted">
        <label className="inline-flex items-center gap-1.5">
          Show
          <NativeSelect value={options.view} onChange={(e) => set({ view: e.target.value as EmbedView })}>
            {EMBED_VIEWS.map((v) => (
              <option key={v} value={v}>
                {EMBED_VIEW_LABELS[v]}
              </option>
            ))}
          </NativeSelect>
        </label>
        {markets.length > 1 && options.view !== 'timeline' && (
          <label className="inline-flex items-center gap-1.5">
            Market
            <NativeSelect value={options.market ?? ''} onChange={(e) => set({ market: e.target.value || null })}>
              <option value="">Soonest open</option>
              {markets.map((m) => (
                <option key={m.date} value={m.date}>
                  {m.label}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        {options.view !== 'number' && (
          <Checkbox checked={options.axes} onCheckedChange={(axes) => set({ axes })}>
            Axes
          </Checkbox>
        )}
      </div>
      {/* The page's own policy lets it be framed; sandboxed here all the same: it only has to show itself. */}
      <iframe
        key={query}
        src={`${embedPath}${query}`}
        title={`Preview of the embed: ${title}`}
        sandbox="allow-popups allow-popups-to-escape-sandbox"
        loading="lazy"
        className="w-full border border-rule"
        style={{ height }}
      />
      <CopyField
        value={embedSnippet(options, src, title)}
        wrap
        onCopied={() => track('share_copied', { target: 'embed' })}
      />
    </div>
  );
}
