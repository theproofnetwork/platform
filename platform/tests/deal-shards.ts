/**
 * Deals test files out to CI shards by the time they take (#364). Vitest's own `--shard` deals by a hash of the path,
 * about as many files to each shard, which left one shard with twice the time of another (73 s and 166 s in the first
 * run). Here the heaviest file goes first, each to the shard with the least so far, which keeps the shards within
 * one file's time of each other.
 *
 * Every shard job computes the same deal, from the same files and the same weights (`shard-weights.json`), so each
 * file is in exactly one shard: the deal never looks at which shard asks.
 */

/** The seconds a file takes, from the weights; the median of the known ones for a file that has none yet. */
export function weightOf(file: string, weights: Record<string, number>): number {
  const known = weights[file];
  if (known !== undefined) return known;
  const all = Object.values(weights).sort((a, b) => a - b);
  return all.length === 0 ? 1 : all[Math.floor(all.length / 2)];
}

/** `files` (paths) in `count` groups, `result[i]` being shard `i + 1`. */
export function dealShards(files: string[], weights: Record<string, number>, count: number): string[][] {
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], seconds: 0 }));
  const heaviestFirst = files
    .map((file) => ({ file, seconds: weightOf(file, weights) }))
    .sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : 1));
  for (const { file, seconds } of heaviestFirst) {
    // The first of the lightest: a tie goes to the lowest shard, so the deal is the same wherever it is computed.
    const lightest = shards.reduce((least, shard) => (shard.seconds < least.seconds ? shard : least));
    lightest.files.push(file);
    lightest.seconds += seconds;
  }
  return shards.map((shard) => shard.files);
}
