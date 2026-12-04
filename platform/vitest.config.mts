import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { configDefaults, defineConfig } from 'vitest/config';
import { dealShards } from './tests/deal-shards.ts';

/**
 * `vitest --shard=i/n` with the files dealt out by the seconds they take (tests/deal-shards.ts, #364), not by a hash
 * of their path. Only the sharding differs from vitest's own sequencer; the order of the files in a shard is as before.
 */
class WeightedShardSequencer extends BaseSequencer {
  async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const weights = JSON.parse(readFileSync(new URL('./tests/shard-weights.json', import.meta.url), 'utf8'));
    const root = this.ctx.config.root.replaceAll('\\', '/');
    const pathOf = (spec: TestSpecification) => spec.moduleId.replaceAll('\\', '/').slice(root.length + 1);
    const mine = new Set(dealShards(files.map(pathOf), weights, count)[index - 1]);
    return files.filter((spec) => mine.has(pathOf(spec)));
  }
}

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    setupFiles: ['./tests/setup-env.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    sequence: { sequencer: WeightedShardSequencer },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          // Everything outside tests/integration, so that a new folder under tests/ runs here and is not dropped.
          include: ['tests/**/*.test.ts'],
          exclude: [...configDefaults.exclude, 'tests/integration/**'],
          // These files share nothing: no database, and their temporary folders are made unique. So they run side by
          // side, as vitest does by default (they ran one after the other, which took 98 s in CI, #364).
          fileParallelism: true,
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          // Integration tests share one Postgres database and truncate between files, so they must not run in
          // parallel with each other.
          fileParallelism: false,
        },
      },
    ],
  },
});
