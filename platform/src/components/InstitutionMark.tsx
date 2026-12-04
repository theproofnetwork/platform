import { cn } from '@/components/ui/cn';
import { markFor } from '@/lib/institution-mark';

/** The sizes the pages use: in a table row, and in the heading of an institution's page. */
export const MARK_SIZE = { row: 16, heading: 28 } as const;

/**
 * The small grey mark to the left of an institution's name: a monogram made from the name (`lib/institution-mark.ts`),
 * or a logo where one is given. A square with rounded corners, muted text on the highlight colour with a thin rule
 * border, so it sits quietly in light and dark alike.
 *
 * - Decoration only: `aria-hidden`, and not selectable, so it is never read out or copied with the name next to it.
 * - A fixed box (`size`, in px), so nothing moves when a logo loads, and `align-middle` with no line height of its own
 *   so a row stays as tall as it was.
 * - A server component: no script, no image and no request while it shows a monogram. A logo, once there is one, is a
 *   file from this site (`institutionLogoPath`), made grey by CSS so that the file keeps its colours.
 *
 * `logos` is the set of names that have a logo; leave it out to show monograms only, which no page does differently
 * yet. The name stays a link of its own, next to the mark.
 */
export function InstitutionMark({
  name,
  size = MARK_SIZE.row,
  logos,
  className,
}: {
  name: string;
  size?: number;
  logos?: ReadonlySet<string>;
  className?: string;
}) {
  const mark = markFor(name, logos);
  // Letters scale with the box; the more letters, the smaller each (a 3-letter acronym such as "MIT" must fit).
  const letters = mark.kind === 'monogram' ? Array.from(mark.text).length : 0;
  const fontSize = size * (letters <= 1 ? 0.62 : letters === 2 ? 0.5 : 0.4);
  return (
    <span
      aria-hidden="true"
      data-institution-mark={mark.kind}
      style={{ width: size, height: size, borderRadius: Math.round(size / 5), fontSize }}
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-hidden border border-rule bg-highlight align-middle font-sans leading-none font-semibold tracking-tight text-muted select-none',
        className,
      )}
    >
      {mark.kind === 'image' ? (
        // eslint-disable-next-line @next/next/no-img-element -- a small cached file from our own origin; a fixed box
        <img
          src={mark.src}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          className="size-full object-contain p-px opacity-70 grayscale"
        />
      ) : (
        mark.text
      )}
    </span>
  );
}
