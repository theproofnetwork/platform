import { parseArgs } from 'node:util';
import { report } from './sim-book-report';

/**
 * The book against the LMSR, simulated (issue #219, `specs/market-maker.md`). Deterministic: the same seed prints the
 * same tables. No database, no network.
 *
 *   npm run sim:book -- [--seed N] [--markets M] [--markdown]
 *
 * `--markdown` prints GitHub tables, for a pull request. A default run takes well under a minute.
 */
const { values } = parseArgs({
  options: {
    seed: { type: 'string', default: '1' },
    markets: { type: 'string', default: '200' },
    markdown: { type: 'boolean', default: false },
  },
});
const seed = Number(values.seed);
const markets = Number(values.markets);
if (!Number.isInteger(seed) || seed < 0 || seed > 4_294_967_295) {
  throw new Error(`--seed is a whole number from 0 to 4294967295, got ${values.seed}`);
}
if (!Number.isInteger(markets) || markets < 1 || markets > 5_000) {
  throw new Error(`--markets is a whole number from 1 to 5000, got ${values.markets}`);
}

const started = Date.now();
process.stdout.write(report({ seed, markets, markdown: values.markdown ?? false }));
console.error(`(${((Date.now() - started) / 1000).toFixed(1)} s)`);
