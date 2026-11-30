import { describe, expect, it } from 'vitest';
import { anchorView, clampScale, fitView, layoutNetwork, panBy, SCALE, zoomAt } from '../web/app/network.js';

/**
 * BOARD-AC26: the network graph's layout and its pan and zoom arithmetic, without a browser. A plain function of the data:
 * no randomness, no simulation, and opening a relay only changes heights.
 */

const top = { url: 'wss://relay.example.org', name: 'this board', self: true, mirrors: [] as string[] };
const middle = { url: 'wss://b.example.net', name: 'B', operator: 'ada', mirrors: ['wss://relay.example.org/'] };
const bottom = { url: 'wss://c.example.net', name: 'C', operator: 'grace', mirrors: ['wss://b.example.net'] };
const boards = (names: string[]) => ({ state: 'ready' as const, list: names.map((name, i) => ({ name, count: 100 - i })) });

describe('BOARD-AC26: the layers of the network', () => {
  it('BOARD-AC26 puts a relay below the relays it copies from, by how far down the chain it is, and draws only what is copied', () => {
    const map = layoutNetwork([top, middle, bottom]);
    const layer = (id: string) => map.nodes.find((n) => n.id === id)!.layer;
    expect(layer('wss://relay.example.org')).toBe(0);
    expect(layer('wss://b.example.net')).toBe(1);
    expect(layer('wss://c.example.net')).toBe(2);
    expect(map.edges.map((e) => e.kind)).toEqual(['copies', 'copies']);
    expect(map.nodes.every((n) => n.kind === 'relay')).toBe(true); // no registrar and no identity service: certificates need nobody to ask
  });

  it('BOARD-AC26 marks a relay somebody else runs as external, and this board’s own as not', () => {
    const map = layoutNetwork([top, middle]);
    expect(map.nodes.find((n) => n.id === 'wss://relay.example.org')).toMatchObject({ self: true, external: false });
    expect(map.nodes.find((n) => n.id === 'wss://b.example.net')).toMatchObject({ self: false, external: true, sub: 'run by ada' });
  });

  it('BOARD-AC26 shows a relay that is only named as a source, and says it is not listed', () => {
    const map = layoutNetwork([{ url: 'wss://c.example.net', mirrors: ['wss://stranger.example.com'] }]);
    expect(map.nodes.find((n) => n.id === 'wss://stranger.example.com')).toMatchObject({ kind: 'relay', listed: false, sub: 'not listed' });
  });

  it('BOARD-AC26 survives operators who declare a cycle: one edge is marked as closing it, and every box still has a place', () => {
    const map = layoutNetwork([{ url: 'wss://a.example.net', mirrors: ['wss://b.example.net'] }, { url: 'wss://b.example.net', mirrors: ['wss://c.example.net'] }, { url: 'wss://c.example.net', mirrors: ['wss://a.example.net'] }]);
    expect(map.edges.filter((e) => e.loop)).toHaveLength(1);
    expect(new Set(map.nodes.map((n) => n.layer)).size).toBe(3);
    expect(layoutNetwork([{ url: 'wss://a.example.net', mirrors: ['wss://a.example.net'] }]).edges).toEqual([]);
  });

  it('BOARD-AC26 never overlaps two boxes, is the same for the same relays in any order, and fits its picture', () => {
    const relays = [top, middle, bottom, { url: 'wss://d.example.net', mirrors: ['wss://relay.example.org'] }];
    const open = new Set(['wss://b.example.net', 'wss://relay.example.org']);
    const b = { 'wss://b.example.net': boards(['a', 'b', 'c', 'd', 'e']), 'wss://relay.example.org': boards(['x', 'y']) };
    const map = layoutNetwork(relays, { expanded: open, boards: b });
    for (const n of map.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.x + n.w).toBeLessThanOrEqual(map.width);
      expect(n.y + n.h).toBeLessThanOrEqual(map.height);
    }
    for (let i = 0; i < map.nodes.length; i += 1) {
      for (let j = i + 1; j < map.nodes.length; j += 1) {
        const a = map.nodes[i];
        const c = map.nodes[j];
        expect(a.x + a.w <= c.x || c.x + c.w <= a.x || a.y + a.h <= c.y || c.y + c.h <= a.y, `${a.id} and ${c.id}`).toBe(true);
      }
    }
    expect(layoutNetwork([...relays].reverse(), { expanded: open, boards: b })).toEqual(map);
  });

  it('BOARD-AC26 draws an empty network for no relays', () => {
    expect(layoutNetwork([]).nodes).toEqual([]);
    expect(layoutNetwork([]).edges).toEqual([]);
  });
});

describe('BOARD-AC26: opening a relay shows its boards without rearranging the rest', () => {
  const relays = [top, middle, bottom];
  const closed = layoutNetwork(relays);
  const info = { 'wss://b.example.net': boards(['qed:general', 'qed:problem:erdos-10', 'qed:topic:lean', 'qed:topic:exports', 'qed:market:m']) };
  const opened = layoutNetwork(relays, { expanded: new Set(['wss://b.example.net']), boards: info });
  const at = (map: typeof closed, id: string) => map.nodes.find((n) => n.id === id)!;

  it('BOARD-AC26 puts a chip for each board inside the box, two to a row, busiest first, and makes the box taller', () => {
    const box = at(opened, 'wss://b.example.net');
    expect(box.open).toBe(true);
    expect(box.chips.map((c) => c.name)).toEqual(['qed:general', 'qed:problem:erdos-10', 'qed:topic:lean', 'qed:topic:exports', 'qed:market:m']);
    expect(box.chips[0].y).toBe(box.chips[1].y);
    expect(box.chips[2].y).toBeGreaterThan(box.chips[0].y);
    for (const c of box.chips) {
      expect(c.x).toBeGreaterThanOrEqual(0);
      expect(c.x + c.w).toBeLessThanOrEqual(box.w);
      expect(c.y + c.h).toBeLessThanOrEqual(box.h);
    }
    expect(box.h).toBeGreaterThan(at(closed, 'wss://b.example.net').h);
    expect(at(closed, 'wss://b.example.net').chips).toEqual([]);
  });

  it('BOARD-AC26 moves nothing sideways: every box keeps its column and the order of its row; only what is below it moves down', () => {
    for (const n of closed.nodes) {
      const after = at(opened, n.id);
      expect(after.x, n.id).toBe(n.x);
      expect(after.layer).toBe(n.layer);
      if (n.layer <= at(closed, 'wss://b.example.net').layer) expect(after.y, n.id).toBe(n.y);
      else expect(after.y, n.id).toBeGreaterThan(n.y);
    }
  });

  it('BOARD-AC26 says what it is doing when the boards are not known yet, or could not be read, or there are none', () => {
    const note = (state: string, extra = {}) => at(layoutNetwork(relays, { expanded: new Set(['wss://b.example.net']), boards: { 'wss://b.example.net': { state, list: [], ...extra } as never } }), 'wss://b.example.net').note;
    expect(note('loading')).toMatch(/reading/);
    expect(note('error', { error: 'refused' })).toMatch(/could not be read: refused/);
    expect(note('ready')).toBe('no boards yet');
    expect(at(opened, 'wss://b.example.net').note).toBe('');
  });

  it('BOARD-AC26 shows at most twelve chips and says how many more there are', () => {
    const many = boards(Array.from({ length: 20 }, (_, i) => `qed:topic:t${i}`));
    const box = at(layoutNetwork(relays, { expanded: new Set(['wss://b.example.net']), boards: { 'wss://b.example.net': many } }), 'wss://b.example.net');
    expect(box.chips).toHaveLength(12);
    expect(box.more).toBe(8);
  });

  it('BOARD-AC26 only a relay that is in the picture can be opened', () => {
    const map = layoutNetwork(relays, { expanded: new Set(['https://nobody.example.org']) });
    expect(map.nodes.every((n) => !n.open)).toBe(true);
  });
});

describe('BOARD-AC26: panning and zooming', () => {
  const view = { tx: 40, ty: 20, k: 1 };

  it('BOARD-AC26 zooms about a point, which stays where it is on the screen', () => {
    const z = zoomAt(view, 2, 300, 200);
    expect(z.k).toBe(2);
    // the layout point under (300, 200) before and after
    expect((300 - view.tx) / view.k).toBeCloseTo((300 - z.tx) / z.k);
    expect((200 - view.ty) / view.k).toBeCloseTo((200 - z.ty) / z.k);
    const back = zoomAt(z, 0.5, 300, 200);
    expect(back.k).toBeCloseTo(1);
    expect(back.tx).toBeCloseTo(view.tx);
  });

  it('BOARD-AC26 never zooms past the limits, however hard it is pushed', () => {
    expect(zoomAt(view, 1000, 0, 0).k).toBe(SCALE.max);
    expect(zoomAt(view, 0.00001, 0, 0).k).toBe(SCALE.min);
    expect(clampScale(1)).toBe(1);
    expect(zoomAt({ tx: 0, ty: 0, k: SCALE.max }, 5, 10, 10).tx).toBe(0);
  });

  it('BOARD-AC26 pans by what the pointer moved', () => {
    expect(panBy(view, 15, -5)).toEqual({ tx: 55, ty: 15, k: 1 });
  });

  it('BOARD-AC26 fits the whole picture, centred, and does not blow a small one up', () => {
    const big = fitView({ width: 2000, height: 1000 }, { width: 800, height: 500 });
    expect(big.k).toBeCloseTo(0.388, 3); // (800 - 2 * 12) / 2000
    expect(big.tx + 2000 * big.k).toBeLessThanOrEqual(800);
    const small = fitView({ width: 300, height: 200 }, { width: 800, height: 500 });
    expect(small.k).toBe(1);
    expect(small.tx).toBe(250);
  });

  it('BOARD-AC26 keeps a box where it was on the screen when it grows or moves in the layout', () => {
    const before = { x: 100, y: 200 };
    const after = { x: 100, y: 260 }; // it moved down by 60 in the layout
    const shifted = anchorView({ tx: 10, ty: 10, k: 2 }, before, after);
    // screen position = layout * k + t
    expect(after.y * shifted.k + shifted.ty).toBeCloseTo(before.y * 2 + 10);
    expect(after.x * shifted.k + shifted.tx).toBeCloseTo(before.x * 2 + 10);
  });
});
