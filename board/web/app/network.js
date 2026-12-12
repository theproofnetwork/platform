/**
 * The network graph, as plain data: relays, which relays they copy notes from, and (when a relay is opened) the boards on
 * it, placed in layers; and the arithmetic of panning and zooming it. No DOM, no randomness, no simulation: the same
 * input gives the same picture, so nothing moves unless the data does.
 */
import { hostOf, normalizeAddress } from './model.js';

/**
 * @typedef {{ name: string, count: number | null, only?: number | null }} BoardEntry
 * @typedef {{ state: 'idle' | 'loading' | 'ready' | 'error', list: BoardEntry[], error?: string }} BoardInfo
 * @typedef {{ name: string, count: number | null, only: number | null, x: number, y: number, w: number, h: number }} Chip
 * @typedef {{
 *   id: string, kind: 'relay', label: string, sub: string, listed: boolean, self: boolean, external: boolean,
 *   x: number, y: number, w: number, h: number, layer: number, open: boolean, chips: Chip[], more: number, note: string, alone: boolean
 * }} NetNode
 * @typedef {{ from: string, to: string, kind: 'copies', loop: boolean, path: string, mx: number, my: number }} NetEdge
 */

/**
 * The relays that are listed, which relays each copies notes from, and, for the ones that are open, their boards. A relay
 * that is copied from is above the relay that copies it; arrows follow the notes (they go down). A cycle that operators
 * declare (A copies B copies A) is drawn once with its closing edge marked, not looped. Who is registered is not part of
 * this picture: every note carries the registrar's certificate for its key, so no relay needs to ask anyone.
 * @param {Array<{url: string, name?: string, operator?: string | null, self?: boolean, mirrors?: string[]}>} relays
 * @param {{ boards?: Record<string, BoardInfo>, expanded?: Set<string>, nodeW?: number, headH?: number, chipH?: number, chipGap?: number, chipsMax?: number, gapX?: number, gapY?: number, pad?: number }} [options]
 */
export function layoutNetwork(relays, options = {}) {
  const o = { nodeW: 244, headH: 62, chipH: 22, chipGap: 4, chipsMax: 12, gapX: 40, gapY: 70, pad: 28, boards: {}, expanded: new Set(), ...options };
  /** @type {Map<string, NetNode>} */
  const nodes = new Map();
  /** @type {Array<{from: string, to: string, kind: 'copies', loop: boolean}>} */
  const edges = [];
  const add = (id, kind, label, sub = '', listed = false, self = false, external = false) => {
    const have = nodes.get(id);
    if (have) {
      if (listed) Object.assign(have, { kind, label, sub, listed, self, external });
      return have;
    }
    const node = { id, kind, label, sub, listed, self, external, x: 0, y: 0, w: o.nodeW, h: o.headH, layer: 0, open: false, chips: [], more: 0, note: '', alone: false };
    nodes.set(id, node);
    return node;
  };
  const edge = (from, to, kind) => {
    if (from !== to && !edges.some((e) => e.from === from && e.to === to && e.kind === kind)) edges.push({ from, to, kind, loop: false });
  };

  for (const r of relays) {
    const id = normalizeAddress(r.url);
    const external = !r.self;
    add(id, 'relay', r.name && r.name !== r.url ? r.name : hostOf(r.url), r.self ? 'this board' : r.operator ? `run by ${r.operator}` : '', true, !!r.self, external);
    for (const m of r.mirrors ?? []) {
      const source = normalizeAddress(m);
      if (!nodes.has(source)) add(source, 'relay', hostOf(source), 'not listed', false, false, true);
      edge(source, id, 'copies');
    }
  }

  // A relay that no arrow touches copies from nobody and nobody says it copies from it.
  for (const [id, node] of nodes) node.alone = node.kind === 'relay' && !edges.some((e) => e.from === id || e.to === id);

  // The boards of the relays that are open: chips inside the box, two to a row, the busiest first.
  const chipW = (o.nodeW - 24 - 6) / 2;
  for (const [id, node] of nodes) {
    if (node.kind !== 'relay' || !o.expanded.has(id)) continue;
    const info = o.boards[id];
    const list = info?.list ?? [];
    const shown = list.slice(0, o.chipsMax);
    node.open = true;
    node.chips = shown.map((b, i) => ({ name: b.name, count: b.count, only: b.only ?? null, x: 12 + (i % 2) * (chipW + 6), y: o.headH + Math.floor(i / 2) * (o.chipH + o.chipGap), w: chipW, h: o.chipH }));
    node.more = Math.max(0, list.length - shown.length);
    let h = o.headH + Math.ceil(shown.length / 2) * (o.chipH + o.chipGap) + 8;
    if (node.more > 0) h += 22;
    if (!info || info.state === 'loading' || info.state === 'idle') node.note = 'reading the boards…';
    else if (info.state === 'error') node.note = `could not be read: ${(info.error ?? '').slice(0, 60)}`;
    else if (list.length === 0) node.note = 'no boards yet';
    if (node.note) h += 26;
    node.h = h;
  }

  // Cycles in what operators declare: find the edges that close one (depth first, in a fixed order) and keep them out of the layering.
  const ids = [...nodes.keys()].sort();
  const outOf = (id) => edges.filter((e) => e.from === id).sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : a.kind < b.kind ? -1 : 1));
  const state = new Map();
  const visit = (id) => {
    state.set(id, 1);
    for (const e of outOf(id)) {
      if (state.get(e.to) === 1) e.loop = true;
      else if (!state.get(e.to)) visit(e.to);
    }
    state.set(id, 2);
  };
  for (const id of ids) if (!state.get(id)) visit(id);

  const parents = (id) => edges.filter((e) => e.to === id && !e.loop).map((e) => e.from);
  const children = (id) => edges.filter((e) => e.from === id && !e.loop).map((e) => e.to);
  const layerOf = new Map();
  const depth = (id) => {
    if (layerOf.has(id)) return layerOf.get(id);
    const ps = parents(id);
    const d = ps.length === 0 ? 0 : 1 + Math.max(...ps.map(depth));
    layerOf.set(id, d);
    return d;
  };
  for (const id of ids) depth(id);
  const layerCount = ids.length ? Math.max(...ids.map((id) => layerOf.get(id))) + 1 : 0;
  const kindRank = { relay: 0 };
  const layers = Array.from({ length: layerCount }, (_, l) =>
    ids.filter((id) => layerOf.get(id) === l).sort((a, b) => {
      const na = nodes.get(a);
      const nb = nodes.get(b);
      return kindRank[na.kind] - kindRank[nb.kind] || (na.label < nb.label ? -1 : na.label > nb.label ? 1 : a < b ? -1 : 1);
    }),
  );
  // Each box near the middle of the boxes it is joined to: two sweeps, down then up. Opening a relay changes heights only,
  // never this order, so it never moves a box sideways.
  const index = (id) => layers[layerOf.get(id)].indexOf(id);
  const reorder = (l, neighbours) => {
    const key = (id) => {
      const ns = neighbours(id);
      return ns.length ? ns.reduce((s, n) => s + index(n), 0) / ns.length : index(id);
    };
    const before = new Map(layers[l].map((id) => [id, key(id)]));
    layers[l] = [...layers[l]].sort((a, b) => before.get(a) - before.get(b) || (a < b ? -1 : 1));
  };
  for (let pass = 0; pass < 2; pass += 1) {
    for (let l = 1; l < layerCount; l += 1) reorder(l, parents);
    for (let l = layerCount - 2; l >= 0; l -= 1) reorder(l, children);
  }
  const widest = Math.max(1, ...layers.map((l) => l.length));
  const width = o.pad * 2 + widest * o.nodeW + (widest - 1) * o.gapX;
  let top = o.pad;
  layers.forEach((ids2, l) => {
    const rowW = ids2.length * o.nodeW + (ids2.length - 1) * o.gapX;
    ids2.forEach((id, i) => {
      const n = nodes.get(id);
      n.layer = l;
      n.x = o.pad + (width - 2 * o.pad - rowW) / 2 + i * (o.nodeW + o.gapX);
      n.y = top;
    });
    top += Math.max(...ids2.map((id) => nodes.get(id).h)) + o.gapY;
  });
  const height = Math.max(top - o.gapY, o.pad) + o.pad;

  const drawn = edges.map((e) => {
    const a = nodes.get(e.from);
    const b = nodes.get(e.to);
    const x1 = a.x + a.w / 2;
    const y1 = a.y + a.h;
    const x2 = b.x + b.w / 2;
    const y2 = b.y;
    const ym = (y1 + y2) / 2;
    // The edge that closes a cycle goes up the side of the boxes instead of through them.
    const path = e.loop
      ? `M${(a.x + a.w).toFixed(1)} ${(a.y + 28).toFixed(1)} C${(a.x + a.w + 60).toFixed(1)} ${(a.y + 28).toFixed(1)} ${(b.x + b.w + 60).toFixed(1)} ${(b.y + 28).toFixed(1)} ${(b.x + b.w).toFixed(1)} ${(b.y + 28).toFixed(1)}`
      : `M${x1.toFixed(1)} ${y1.toFixed(1)} C${x1.toFixed(1)} ${ym.toFixed(1)} ${x2.toFixed(1)} ${ym.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    // where a label sits: the middle of the curve (it is symmetric about it), or beside the loop
    const mx = e.loop ? Math.max(a.x + a.w, b.x + b.w) + 45 : (x1 + x2) / 2;
    const my = e.loop ? (a.y + b.y) / 2 + 28 : (y1 + y2) / 2;
    return { ...e, path, mx, my };
  });
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  drawn.sort((a, b) => order(a.from, b.from) || order(a.to, b.to) || order(a.kind, b.kind));
  return { width, height, nodes: [...nodes.values()].sort((a, b) => a.layer - b.layer || a.x - b.x), edges: drawn };
}

/** The key for the pair of relays two addresses make, whichever comes first. */
export function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

// ---------------------------------------------------------------------------
// Panning and zooming: the view is {tx, ty, k}, a screen point is (layout point) * k + (tx, ty).
// ---------------------------------------------------------------------------

export const SCALE = { min: 0.2, max: 3 };

/** @param {number} k */
export function clampScale(k) {
  return Math.min(SCALE.max, Math.max(SCALE.min, k));
}

/**
 * Zoom by `factor`, keeping the point under (cx, cy), in screen coordinates, where it is: the way a map zooms
 * under the cursor.
 * @param {{tx: number, ty: number, k: number}} view
 */
export function zoomAt(view, factor, cx, cy) {
  const k = clampScale(view.k * factor);
  const f = k / view.k;
  return { k, tx: cx - (cx - view.tx) * f, ty: cy - (cy - view.ty) * f };
}

/** @param {{tx: number, ty: number, k: number}} view */
export function panBy(view, dx, dy) {
  return { ...view, tx: view.tx + dx, ty: view.ty + dy };
}

/**
 * The view that shows the whole picture, centred, at no more than its natural size (a small graph is not blown up).
 * @param {{width: number, height: number}} bounds @param {{width: number, height: number}} size
 */
export function fitView(bounds, size, margin = 12) {
  const k = clampScale(Math.min((size.width - 2 * margin) / bounds.width, (size.height - 2 * margin) / bounds.height, 1));
  return { k, tx: (size.width - bounds.width * k) / 2, ty: Math.max(margin, (size.height - bounds.height * k) / 2) };
}

/**
 * After the picture changes (a relay opened, new data), the view that keeps one box where it was on the screen, so what
 * the person is looking at does not jump.
 * @param {{tx: number, ty: number, k: number}} view @param {{x: number, y: number}} before @param {{x: number, y: number}} after
 */
export function anchorView(view, before, after) {
  return { ...view, tx: view.tx + (before.x - after.x) * view.k, ty: view.ty + (before.y - after.y) * view.k };
}
