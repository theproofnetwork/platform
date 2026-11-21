/**
 * The qedmarket wordmark: a black square (the end-of-proof tombstone, ∎) sits
 * after "qed", rolls right over "market" with each letter fading in as the
 * square passes it, and lands as "qedmarket ∎". Ported from the `proofLogo`
 * prototype in `design/logo/logo.js`.
 *
 * Browser-only: it measures Georgia's glyphs with `getExtentOfChar`. Colour
 * comes from the SVG's CSS `color`.
 */

const NS = 'http://www.w3.org/2000/svg';
const FONT = "Georgia, 'Times New Roman', serif";
const F = 100;
const FADE = 380;
const N = 6;
const HOLD = 500;
const ROLLS = 2000;

const easeInOut = (t: number) => 0.5 - 0.5 * Math.cos(Math.PI * t);
const rad = (a: number) => (a * Math.PI) / 180;

function el<K extends keyof SVGElementTagNameMap>(
  parent: Element,
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, String(attrs[k]));
  parent.append(e);
  return e;
}

interface Char {
  el: SVGTextElement;
  cx: number;
}

/** A word as one <text> per character, so each can fade on its own, at natural spacing. */
function word(svg: SVGSVGElement, str: string, x: number): { chars: Char[]; width: number } {
  const probe = el(svg, 'text', { 'font-family': FONT, 'font-size': F, x, y: 0 });
  probe.textContent = str;
  const chars = [...str].map((ch, i) => {
    const box = probe.getExtentOfChar(i);
    const t = el(svg, 'text', { 'font-family': FONT, 'font-size': F, fill: 'currentColor', x: box.x, y: 0 });
    t.textContent = ch;
    return { el: t, cx: box.x + box.width / 2 };
  });
  const width = probe.getComputedTextLength();
  probe.remove();
  return { chars, width };
}

export interface LogoPlayer {
  /** Run the animation from the start. */
  play(): void;
  /** Stop any running frame loop. */
  stop(): void;
}

/** Draw the logo into an empty `<svg>` at rest ("qedmarket ∎") and return its player. */
export function mountLogo(svg: SVGSVGElement): LogoPlayer {
  svg.replaceChildren();
  const qed = word(svg, 'qed', 0);
  const market = word(svg, 'market', qed.width);
  const gStart = 0.05 * F;
  const gEnd = 0.17 * F; // about a TeX thin space before the ∎
  const s = (market.width + gStart + gEnd) / N; // N rolls land exactly in the ∎ spot
  const x0 = qed.width + gStart;
  svg.setAttribute('viewBox', `-2 -80 ${x0 + N * s + s + 4} 106`);
  const cube = el(svg, 'rect', { x: 0, y: -s, width: s, height: s, fill: 'currentColor' });
  const total = HOLD + ROLLS;
  const hidden = market.chars;
  let passedAt: (number | undefined)[] = [];

  function draw(t: number) {
    let x = x0 + N * s;
    let a = 0;
    if (t < HOLD) x = x0;
    else if (t < total) {
      // Ease the whole run, not each roll: it starts and stops gently and never pauses between rolls.
      const u = N * easeInOut((t - HOLD) / ROLLS);
      const k = Math.min(N - 1, Math.floor(u));
      x = x0 + k * s;
      a = 90 * (u - k);
    }
    cube.setAttribute('transform', `rotate(${a} ${x + s} 0) translate(${x} 0)`);
    // Tipping clockwise over its bottom-right edge, the trailing (left) edge lifts to here:
    const trail = x + s * (1 - Math.cos(rad(a)));
    hidden.forEach((c, i) => {
      if (t >= HOLD && trail >= c.cx && passedAt[i] === undefined) passedAt[i] = t;
      const at = passedAt[i];
      c.el.style.opacity = String(at === undefined ? 0 : Math.min(1, (t - at) / FADE));
    });
  }

  let raf = 0;
  let start: number | null = null;
  function frame(now: number) {
    start ??= now;
    const t = now - start;
    draw(t);
    if (t < total + FADE) raf = requestAnimationFrame(frame);
  }

  // Rest state: everything shown.
  passedAt = hidden.map(() => -1e9);
  draw(1e9);

  return {
    play() {
      cancelAnimationFrame(raf);
      start = null;
      passedAt = [];
      draw(0);
      raf = requestAnimationFrame(frame);
    },
    stop() {
      cancelAnimationFrame(raf);
    },
  };
}
