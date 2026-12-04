import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Issue #361: the link previews of the rankings and of an institution. The reads are replaced by fixed rows, so the
 * images are really drawn with no database; `tests/integration/institution-images.test.ts` has them over real reads.
 */

const { U, board } = vi.hoisted(() => ({ U: 1_000_000n, board: { calls: [] as unknown[] } }));
vi.mock('@/server/views', () => ({
  rankedInstitutions: async () => [
    { name: 'ETH Zurich', traders: 6 },
    { name: 'Example University', traders: 6 },
  ],
  ranking: async (q: unknown) => {
    board.calls.push(q);
    return [1, 2, 3, 4, 5].map((rank) => ({
      rank,
      handle: `trader-${rank}`,
      netWorthMicro: BigInt(2000 - rank * 100) * U,
      realisedMicro: BigInt(300 - rank * 80) * U,
      winRate: 0.5,
      volumeMicro: 900n * U,
      openedMarkets: rank,
      proofs: rank,
    }));
  },
}));
vi.mock('@/server/institution-stats', () => {
  const rows = [
    {
      rank: 1,
      name: 'ETH Zurich',
      traders: 6,
      gainMicro: 1200n * U,
      averageGainMicro: 200n * U,
      proofs: 2,
      volumeMicro: 0n,
    },
    {
      rank: 2,
      name: 'Example University',
      traders: 6,
      gainMicro: -60n * U,
      averageGainMicro: -10n * U,
      proofs: 1,
      volumeMicro: 0n,
    },
  ];
  return {
    institutionRanking: async () => rows,
    findInstitution: async (name: string) => {
      const row = rows.find((r) => r.name === name);
      return row
        ? { ...row, ranks: { average: row.rank, total: row.rank, proofs: row.rank, of: 2 }, best: null }
        : null;
    },
  };
});
// No network for the fonts: the renderer's own are drawn.
vi.mock('@/server/og', async (original) => ({
  ...(await original<typeof import('@/server/og')>()),
  previewFonts: async () => undefined,
}));

import { GET as institutionImage } from '@/app/institutions/[name]/image/route';
import { GET as institutionsImage } from '@/app/institutions/image/route';
import { GET as rankingImage } from '@/app/ranking/image/route';

const get = (path: string) => new Request(`http://test.local${path}`);

/** Width and height from a PNG's header, after its eight-byte signature and the IHDR chunk's length and name. */
function size(png: Uint8Array): [number, number] {
  const view = new DataView(png.buffer, png.byteOffset);
  return [view.getUint32(16), view.getUint32(20)];
}

async function png(res: Response): Promise<Uint8Array> {
  return new Uint8Array(await res.arrayBuffer());
}

/** What every preview says in its headers: a PNG, kept by clients for a while. */
function expectImage(res: Response, bytes: Uint8Array) {
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('image/png');
  expect(res.headers.get('cache-control')).toMatch(/^public, max-age=\d+$/);
  expect([...bytes.slice(1, 4)].map((b) => String.fromCharCode(b)).join('')).toBe('PNG');
  // The size the services ask for, 1200 by 630 (#220).
  expect(size(bytes)).toEqual([1200, 630]);
}

beforeEach(() => {
  board.calls.length = 0;
});

describe('the ranking’s preview image (#361)', () => {
  it('F-361-AC4: is a 1200 by 630 PNG of the top five, kept for a while', async () => {
    const res = await rankingImage(get('/ranking/image'));
    expectImage(res, await png(res));
    // The top five of everyone, by net worth, most first.
    expect(board.calls).toEqual([{ limit: 5, agents: true, sort: 'netWorth', order: 'desc', institution: undefined }]);
  });

  it('F-361-AC1, F-361-AC4: follows the order and the one board in its address, and nothing else', async () => {
    const res = await rankingImage(
      get('/ranking/image?sort=realised&order=asc&institution=ETH%20Zurich&trader=ada&x=1'),
    );
    expectImage(res, await png(res));
    expect(board.calls).toEqual([
      { limit: 5, agents: true, sort: 'realised', order: 'asc', institution: 'ETH Zurich' },
    ]);
    // A sort the ranking doesn't have is the default, and two boards are everyone's: one image each, not one per query.
    board.calls.length = 0;
    const odd = await rankingImage(
      get('/ranking/image?sort=bogus&institution=ETH%20Zurich&institution=Example%20University'),
    );
    expect(odd.status).toBe(200);
    expect(board.calls).toEqual([{ limit: 5, agents: true, sort: 'netWorth', order: 'desc', institution: undefined }]);
  });

  it('F-361-AC4: a board the ranking does not show has no image, as it has no page', async () => {
    const res = await rankingImage(get('/ranking/image?institution=Nowhere'));
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).not.toBe('image/png');
    expect(board.calls).toEqual([]);
  });
});

describe('the institutions’ preview images (#361)', () => {
  it('F-361-AC4: the ranking of institutions is a 1200 by 630 PNG, whichever order', async () => {
    for (const q of ['', '?sort=total', '?sort=proofs&order=asc', '?sort=bogus']) {
      const res = await institutionsImage(get(`/institutions/image${q}`));
      expectImage(res, await png(res));
    }
  });

  it('F-361-AC3: an institution’s image is a PNG; one the ranking does not show is a 404 like an unknown one', async () => {
    const ctx = (name: string) => ({ params: Promise.resolve({ name }) });
    for (const name of ['ETH%20Zurich', 'ETH Zurich', 'Example%20University']) {
      const res = await institutionImage(get(`/institutions/${name}/image`), ctx(name));
      expectImage(res, await png(res));
    }
    const unknown = await institutionImage(get('/institutions/Nowhere/image'), ctx('Nowhere'));
    const odd = await institutionImage(get('/institutions/%E0%A4%A/image'), ctx('%E0%A4%A'));
    expect(unknown.status).toBe(404);
    expect(odd.status).toBe(404);
    expect(await unknown.text()).toBe(await odd.text());
  });
});
