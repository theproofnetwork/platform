'use client';

import { useEffect, useRef } from 'react';
import { mountLogo, type LogoPlayer } from './logo-animation';

/**
 * Whether the animation has run in this page load. Module state survives
 * client-side navigation even if the logo remounts, so it plays only once.
 */
let played = false;

/**
 * The animated wordmark. It plays once when the site loads, and not again on
 * client-side navigation or a click. With reduced motion it just shows "qedmarket ∎".
 */
export function Logo({ className }: { className?: string }) {
  const ref = useRef<SVGSVGElement>(null);
  const player = useRef<LogoPlayer | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Georgia must be loaded before its glyphs are measured.
    void document.fonts.ready.then(() => {
      if (cancelled || !ref.current) return;
      player.current = mountLogo(ref.current);
      if (played) return;
      played = true;
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) player.current.play();
    });
    return () => {
      cancelled = true;
      player.current?.stop();
    };
  }, []);

  return (
    <svg
      ref={ref}
      role="img"
      aria-label="qedmarket"
      // The measured box at rest, so the navbar does not jump when it mounts.
      viewBox="-2 -80 565 106"
      className={className}
    >
      {/* Before the script runs, the animation's first frame, "qed ∎", in the HTML (#289): the wordmark shows with the
          page rather than once JavaScript and Georgia have loaded. `mountLogo` replaces it and rolls on from there. */}
      <text fontFamily="Georgia, 'Times New Roman', serif" fontSize={100} fill="currentColor" x={0} y={0}>
        qed
      </text>
      <rect x={0} y={-56.3} width={56.3} height={56.3} fill="currentColor" transform="translate(166.7 0)" />
    </svg>
  );
}
