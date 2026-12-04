import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readablePaths, unfollowed } from '../../scripts/test-quick';
import { dealShards, weightOf } from '../deal-shards';

const weightsFile = fileURLToPath(new URL('../shard-weights.json', import.meta.url));
const weights = JSON.parse(readFileSync(weightsFile, 'utf8')) as Record<string, number>;
const integrationDir = fileURLToPath(new URL('../integration', import.meta.url));
const integrationFiles = readdirSync(integrationDir)
  .filter((name) => name.endsWith('.test.ts'))
  .map((name) => `tests/integration/${name}`);

describe('CI shards of the integration tests (#364)', () => {
  it('I364: every integration file is in exactly one shard, for any number of shards', () => {
    expect(integrationFiles.length).toBeGreaterThan(50);
    for (const count of [1, 2, 3, 4, 5, 8]) {
      const shards = dealShards(integrationFiles, weights, count);
      expect(shards).toHaveLength(count);
      expect(shards.flat().sort()).toEqual([...integrationFiles].sort());
    }
  });

  it('I364: the deal is the same whatever order the files come in, so every job computes the same one', () => {
    const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const w = { a: 5, b: 3, c: 3, d: 2, e: 2, f: 1, g: 1 };
    const deal = dealShards(files, w, 3);
    expect(dealShards([...files].reverse(), w, 3)).toEqual(deal);
    expect(
      dealShards(
        [...files].sort(() => 0.5 - Math.random()),
        w,
        3,
      ),
    ).toEqual(deal);
  });

  it('I364: the shards are within the time of one file of each other', () => {
    const w = { a: 26, b: 21, c: 20, d: 14, e: 11, f: 11, g: 10, h: 9, i: 8, j: 8, k: 7, l: 3, m: 3, n: 2, o: 1 };
    const files = Object.keys(w);
    const seconds = (shard: string[]) => shard.reduce((sum, file) => sum + w[file as keyof typeof w], 0);
    for (const count of [2, 3, 4]) {
      const sums = dealShards(files, w, count).map(seconds);
      expect(Math.max(...sums) - Math.min(...sums)).toBeLessThanOrEqual(26);
    }
  });

  it('I364: a file without a weight counts as the median file, so a new test file is dealt out like any other', () => {
    expect(weightOf('new.test.ts', { a: 1, b: 4, c: 90 })).toBe(4);
    expect(weightOf('a', { a: 1, b: 4, c: 90 })).toBe(1);
    expect(weightOf('new.test.ts', {})).toBe(1);
    expect(dealShards(['new.test.ts'], {}, 2).flat()).toEqual(['new.test.ts']);
  });

  it('I364: the weights are seconds, whole numbers of at least 1', () => {
    for (const [file, seconds] of Object.entries(weights)) {
      expect(file, file).toMatch(/^tests\/integration\/[^/]+\.test\.ts$/);
      expect(Number.isInteger(seconds) && seconds >= 1, file).toBe(true);
    }
  });
});

describe('test:quick (#364)', () => {
  it('I364: names the changed files that vitest cannot follow into the tests', () => {
    expect(
      unfollowed([
        'platform/src/server/engine.ts',
        'platform/src/components/Chart.tsx',
        'platform/tests/integration/engine.test.ts',
        'platform/tests/setup-env.ts',
        'platform/drizzle/0050_redeem_pairs.sql',
        'platform/config/institution-domains.json',
        'contract/manifest.schema.json',
        'platform/src/app/globals.css',
        '.github/workflows/platform.yml',
      ]),
    ).toEqual([
      'platform/tests/setup-env.ts',
      'platform/drizzle/0050_redeem_pairs.sql',
      'platform/config/institution-domains.json',
      'contract/manifest.schema.json',
      'platform/src/app/globals.css',
      '.github/workflows/platform.yml',
    ]);
  });

  it('I364: finds the paths a test may spell out to read a changed file as text', () => {
    expect(
      readablePaths([
        'platform/src/app/markets-view.tsx',
        'platform/drizzle/0013_search_links.sql',
        'platform/config/institution-domains.json',
        'platform/tests/unit/a.test.ts',
        'contract/manifest.schema.json',
      ]),
    ).toEqual(['src/app/markets-view.tsx', 'drizzle/0013_search_links.sql', 'config/institution-domains.json']);
  });

  it('I364: has nothing to name when only TypeScript under src and tests changed', () => {
    expect(unfollowed(['platform/src/a.ts', 'platform/tests/unit/b.test.ts'])).toEqual([]);
    expect(unfollowed([])).toEqual([]);
  });
});
