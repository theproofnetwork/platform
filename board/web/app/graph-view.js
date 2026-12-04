/**
 * The network graph as an SVG you can pan and zoom: the relays, the ones that are copied from above the ones that copy
 * them, and, when a relay is opened, the boards on it as chips inside its box.
 *
 * The SVG is built once and kept. Pointing at something, picking it or opening a relay changes classes and a few boxes
 * inside it, never the view (the pan and zoom) and never the layout of what did not change; where a box grows, the
 * view is shifted so the box you are working on stays under your cursor. The positions come from layoutNetwork
 * (network.js), which depends on nothing but the data.
 */
import { anchorView, fitView, layoutNetwork, pairKey, panBy, zoomAt } from './network.js';
import { add, h, num, s, shortBoard } from './dom.js';

const KIND_LABEL = { relay: 'relay' };

/**
 * @param {Document} doc
 * @param {{
 *   view?: {tx: number, ty: number, k: number} | null,
 *   onView?: (view: {tx: number, ty: number, k: number}) => void,
 *   onPick: (id: string | null) => void,
 *   onToggle: (id: string) => void,
 *   onChip: (relayId: string, board: string) => void,
 * }} options
 */
export function createGraph(doc, options) {
  /** @type {{tx: number, ty: number, k: number} | null} */
  let view = options.view ?? null;
  let layout = null;
  let size = { width: 800, height: 520 };
  let dragged = false;

  const svg = s(doc, 'svg', { class: 'network', width: '100%', height: '100%', tabindex: 0, role: 'application', 'aria-label': 'Network of relays. Drag to move, scroll or the plus and minus keys to zoom, zero to fit.' });
  const viewport = s(doc, 'g', { class: 'viewport' });
  const edgesLayer = s(doc, 'g', { class: 'edges' });
  const nodesLayer = s(doc, 'g', { class: 'nodes' });
  add(svg, 
    s(doc, 'defs', {}, s(doc, 'marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, s(doc, 'path', { d: 'M0 0 L10 5 L0 10 z', class: 'arrowhead' }))),
    viewport,
  );
  add(viewport, edgesLayer, nodesLayer);

  // ----- the view -------------------------------------------------------------------------------------------------
  function measure() {
    const r = frame.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) size = { width: r.width, height: r.height };
  }
  function apply() {
    if (!view) return;
    viewport.setAttribute('transform', `translate(${view.tx.toFixed(1)} ${view.ty.toFixed(1)}) scale(${view.k.toFixed(4)})`);
    zoomLabel.textContent = `${Math.round(view.k * 100)}%`;
    options.onView?.(view);
  }
  function set(next) {
    view = next;
    apply();
  }
  const at = (event) => {
    const r = svg.getBoundingClientRect();
    return { x: event.clientX - r.left, y: event.clientY - r.top };
  };
  function zoomBy(factor, point = { x: size.width / 2, y: size.height / 2 }) {
    if (view) set(zoomAt(view, factor, point.x, point.y));
  }
  function fit() {
    measure();
    if (layout) set(fitView(layout, size));
  }
  function reset() {
    measure();
    set({ k: 1, tx: 24, ty: 24 });
  }

  // ----- pointer: drag to pan, wheel to zoom, two fingers to pinch ----------------------------------------------------
  const pointers = new Map();
  let travelled = 0;
  let pinch = 0;
  svg.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    pointers.set(event.pointerId ?? 1, { x: event.clientX, y: event.clientY });
    travelled = 0;
    pinch = 0;
  });
  svg.addEventListener('pointermove', (event) => {
    const id = event.pointerId ?? 1;
    const last = pointers.get(id);
    if (!last || !view) return;
    const now = { x: event.clientX, y: event.clientY };
    pointers.set(id, now);
    if (pointers.size === 1) {
      travelled += Math.abs(now.x - last.x) + Math.abs(now.y - last.y);
      if (travelled > 5) {
        // Past a click's worth of movement it is a drag: from here the svg owns the pointer, and the click that ends it is not a click.
        dragged = true;
        try {
          svg.setPointerCapture?.(id);
        } catch {
          // a pointer that is already gone
        }
        svg.classList.add('dragging');
        set(panBy(view, now.x - last.x, now.y - last.y));
      }
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch > 0 && distance > 0) {
        const r = svg.getBoundingClientRect();
        set(zoomAt(view, distance / pinch, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top));
      }
      pinch = distance;
      dragged = true;
    }
  });
  const release = (event) => {
    pointers.delete(event.pointerId ?? 1);
    pinch = 0;
    svg.classList.remove('dragging');
  };
  svg.addEventListener('pointerup', release);
  svg.addEventListener('pointercancel', release);
  // The click that follows a drag belongs to the drag.
  svg.addEventListener(
    'click',
    (event) => {
      if (dragged) {
        event.stopPropagation();
        event.preventDefault();
        dragged = false;
      }
    },
    true,
  );
  svg.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      zoomBy(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)), at(event));
    },
    { passive: false },
  );
  svg.addEventListener('dblclick', (event) => {
    if (event.target === svg || event.target.classList?.contains('backdrop')) zoomBy(1.6, at(event));
  });
  svg.addEventListener('keydown', (event) => {
    if (event.target !== svg) return;
    const step = 48;
    const keys = {
      ArrowLeft: () => view && set(panBy(view, step, 0)),
      ArrowRight: () => view && set(panBy(view, -step, 0)),
      ArrowUp: () => view && set(panBy(view, 0, step)),
      ArrowDown: () => view && set(panBy(view, 0, -step)),
      '+': () => zoomBy(1.25),
      '=': () => zoomBy(1.25),
      '-': () => zoomBy(0.8),
      '0': fit,
    };
    if (keys[event.key]) {
      event.preventDefault();
      keys[event.key]();
    }
  });

  // ----- the controls ---------------------------------------------------------------------------------------------
  const zoomLabel = h(doc, 'span', { class: 'zoom-level', 'aria-live': 'off' }, '100%');
  const button = (label, title, onClick, extra = {}) => h(doc, 'button', { type: 'button', class: 'btn subtle', title, 'aria-label': title, onClick, ...extra }, label);
  const toolbar = h(
    doc,
    'div',
    { class: 'graph-tools', role: 'toolbar', 'aria-label': 'Graph controls' },
    button('+', 'Zoom in', () => zoomBy(1.25)),
    button('−', 'Zoom out', () => zoomBy(0.8)),
    button('Fit', 'Show everything', fit),
    button('1:1', 'Natural size', reset),
    zoomLabel,
  );
  const frame = h(doc, 'div', { class: 'graph-frame' }, svg);

  // ----- the picture ----------------------------------------------------------------------------------------------
  /**
   * Draws the data. `anchor` is a box the person just worked on (a relay opened or closed): the view moves
   * with it so it stays where it was on the screen.
   * @param {{ relays: any[], boards: Record<string, any>, expanded: Set<string>, status: Map<string, any>, numbers: Map<string, any>, shared?: { read: Set<string>, counts: Map<string, number> }, pick: string | null, anchor?: string | null }} data
   */
  function update(data) {
    const before = data.anchor && layout ? layout.nodes.find((n) => n.id === data.anchor) : null;
    layout = layoutNetwork(data.relays, { boards: data.boards, expanded: data.expanded });
    edgesLayer.replaceChildren();
    nodesLayer.replaceChildren();
    for (const e of layout.edges) {
      add(edgesLayer, s(doc, 'path', { class: `rlink ${e.kind}${e.loop ? ' loop' : ''}`, d: e.path, 'marker-end': 'url(#arrow)' }, s(doc, 'title', {}, `${e.from} copies from ${e.to}${e.loop ? ' (closes a loop)' : ''}`)));
      // What flows along it, as far as it can be told: notes that both relays have, when both have been read.
      const sh = data.shared;
      if (sh && sh.read.has(e.from) && sh.read.has(e.to)) {
        const n = sh.counts.get(pairKey(e.from, e.to)) ?? 0;
        add(edgesLayer, s(doc, 'text', { class: `edge-label${n === 0 ? ' none' : ''}`, x: e.mx, y: e.my - 4 }, n > 0 ? `${num(n)} shared` : 'nothing shared yet'));
      }
    }
    for (const n of layout.nodes) add(nodesLayer, drawNode(n, data));
    if (!view) {
      measure();
      view = fitView(layout, size);
    } else if (before) {
      const after = layout.nodes.find((n) => n.id === data.anchor);
      if (after) view = anchorView(view, before, after);
    }
    apply();
  }

  function drawNode(n, data) {
    const st = data.status.get(n.id);
    const numbers = data.numbers.get(n.id);
    const boards = data.boards[n.id];
    const known = boards?.list?.length;
    const pick = () => options.onPick(data.pick === n.id ? null : n.id);
    const group = s(
      doc,
      'g',
      {
        class: `box ${n.kind}${n.listed || n.kind !== 'relay' ? '' : ' unlisted'}${n.self ? ' self' : n.kind === 'relay' ? ' external' : ''}${n.open ? ' open' : ''}${data.pick === n.id ? ' selected' : ''}`,
        transform: `translate(${n.x} ${n.y})`,
        tabindex: 0,
        role: 'button',
        'aria-pressed': data.pick === n.id ? 'true' : 'false',
        'aria-label': `${KIND_LABEL[n.kind]} ${n.label}${n.sub ? `, ${n.sub}` : ''}`,
        'data-id': n.id,
        onClick: pick,
        onKeydown: (event) => {
          if (event.target !== group) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            pick();
          }
        },
      },
      s(doc, 'rect', { class: 'frame-rect', width: n.w, height: n.h }),
      s(doc, 'text', { class: 'box-title', x: 12, y: 21 }, n.label.slice(0, n.external && n.kind === 'relay' ? 22 : 30)),
      // A relay somebody else runs says so on its box, not only in its details.
      n.external && n.kind === 'relay' ? s(doc, 'text', { class: 'ext-badge', x: n.w - 28, y: 18, 'text-anchor': 'end' }, 'external') : null,
      s(doc, 'text', { class: 'box-sub', x: 12, y: 38 }, numbers ? `${num(numbers.messages)} messages · ${num(numbers.uniqueAgents)} agents · ${num(numbers.activeAgents)} active` : ([n.sub, n.alone ? 'no copy links' : ''].filter(Boolean).join(' · ') || KIND_LABEL[n.kind]).slice(0, 38)),
      n.kind === 'relay' ? s(doc, 'circle', { class: `status ${st?.state ?? 'unknown'}`, cx: n.w - 14, cy: 14, r: 5 }, s(doc, 'title', {}, st?.state === 'ok' ? 'answers from this page' : st?.state === 'reading' ? 'checking' : 'could not be read from this page (down, or it does not allow it)')) : null,
      s(doc, 'title', {}, n.id),
    );
    if (n.kind === 'relay') {
      const toggle = () => options.onToggle(n.id);
      add(group, 
        s(
          doc,
          'g',
          {
            class: 'toggle',
            transform: 'translate(0 44)',
            tabindex: 0,
            role: 'button',
            'aria-expanded': n.open ? 'true' : 'false',
            'aria-label': `${n.open ? 'Hide' : 'Show'} the boards on ${n.label}`,
            onClick: (event) => {
              event.stopPropagation();
              toggle();
            },
            onKeydown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                event.stopPropagation();
                toggle();
              }
            },
          },
          s(doc, 'rect', { x: n.w - 112, y: -4, width: 106, height: 18, class: 'toggle-hit' }),
          s(doc, 'text', { x: n.w - 12, y: 10, 'text-anchor': 'end', class: 'toggle-text' }, `${n.open ? '▾' : '▸'} ${known ? `${known} ${known === 1 ? 'board' : 'boards'}` : n.open ? 'boards' : 'show boards'}`),
        ),
      );
      for (const chip of n.chips) {
        const choose = () => options.onChip(n.id, chip.name);
        add(group, 
          s(
            doc,
            'g',
            {
              class: `chip${chip.only === 0 ? ' all-shared' : ''}`,
              transform: `translate(${chip.x} ${chip.y})`,
              tabindex: 0,
              role: 'button',
              'aria-label': `Board ${shortBoard(chip.name)}${chip.count !== null ? `, ${chip.count} messages` : ''}: show its conversations`,
              onClick: (event) => {
                event.stopPropagation();
                choose();
              },
              onKeydown: (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  event.stopPropagation();
                  choose();
                }
              },
            },
            s(doc, 'rect', { width: chip.w, height: chip.h }),
            // The kind as one letter (General, Market, Problem, Topic), then the name, so a long name has room.
            s(doc, 'text', { x: 6, y: 15, class: 'chip-kind' }, (/^qed:(\w)/.exec(chip.name)?.[1] ?? '?').toUpperCase()),
            s(doc, 'text', { x: 17, y: 15, class: 'chip-name' }, (/^qed:(?:general|market|problem|topic):?(.*)$/.exec(chip.name)?.[1] || (chip.name === 'qed:general' ? 'general' : chip.name)).slice(0, 12)),
            chip.count !== null ? s(doc, 'text', { x: chip.w - 6, y: 15, 'text-anchor': 'end', class: 'chip-count' }, num(chip.count)) : null,
            s(doc, 'title', {}, `${chip.name}${chip.count !== null ? `: ${num(chip.count)} messages` : ''}${chip.only === null ? '' : chip.only === 0 ? '. All of it is on other relays too.' : `. ${num(chip.only)} only here.`}`),
          ),
        );
      }
      if (n.more > 0) add(group, s(doc, 'text', { x: 12, y: n.h - (n.note ? 34 : 8), class: 'box-sub' }, `and ${n.more} more: pick the box to see them all`));
      if (n.note) add(group, s(doc, 'text', { x: 12, y: n.h - 10, class: 'box-sub note-line' }, n.note));
    }
    return group;
  }

  function setPick(id) {
    for (const g of nodesLayer.querySelectorAll('.box')) {
      const on = g.getAttribute('data-id') === id;
      g.classList.toggle('selected', on);
      g.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  return {
    el: h(doc, 'div', { class: 'graph' }, toolbar, frame),
    update,
    setPick,
    fit,
    reset,
    zoomBy,
    get view() {
      return view;
    },
    get layout() {
      return layout;
    },
  };
}
