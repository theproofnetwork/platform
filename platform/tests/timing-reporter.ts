import { appendFileSync, writeFileSync } from 'node:fs';
import type { Reporter, TestModule } from 'vitest/node';

/**
 * Per-file times of a vitest run, for the job summary of the CI run (#364): which files take the time, and how much
 * of it is the tests and how much is loading them (importing the code, the setup file).
 *
 * Not part of `vitest.config.mts`, so the local runs are as they were. CI asks for it on the command line:
 * `vitest run --reporter=default --reporter=./tests/timing-reporter.ts`.
 *
 * - `TEST_TIMINGS_TITLE`: the heading of the summary (for example "Integration tests, shard 2 of 4").
 * - `GITHUB_STEP_SUMMARY`: where the Markdown goes in CI. The slowest files are also printed to the log.
 * - `TEST_TIMINGS_JSON`: a path; the same numbers as JSON, to compare two runs (Windows against CI).
 * - `TEST_TIMINGS_TOP`: how many files the first table lists (default 10). The second table lists all of them.
 *
 * For integration files the summary also has the seconds in the format of `shard-weights.json`, which deals the files
 * out to the shards (`deal-shards.ts`): copy the weights of all shards over it now and then.
 */
type Row = {
  file: string;
  state: string;
  tests: number;
  /** Test bodies and hooks. */
  run: number;
  /** Importing the test file and what it imports. */
  load: number;
  /** The setup file, the environment, the harness. */
  setup: number;
  /** load + setup + run: what the file costs when the files run one after the other. */
  total: number;
};

const seconds = (ms: number) => (ms / 1000).toFixed(1);

function table(rows: Row[]): string {
  const lines = [
    '| File | Total s | Tests s | Load s | Setup s | Tests |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const r of rows) {
    const mark = r.state === 'passed' ? '' : ` (${r.state})`;
    lines.push(
      `| \`${r.file}\`${mark} | ${seconds(r.total)} | ${seconds(r.run)} | ${seconds(r.load)} | ${seconds(r.setup)} | ${r.tests} |`,
    );
  }
  return lines.join('\n');
}

export default class TimingReporter implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>): void {
    const rows: Row[] = modules.map((m) => {
      const d = m.diagnostic();
      const setup = d.environmentSetupDuration + d.prepareDuration + d.setupDuration;
      return {
        file: m.relativeModuleId.replaceAll('\\', '/'),
        state: m.state(),
        tests: Array.from(m.children.allTests()).length,
        run: d.duration,
        load: d.collectDuration,
        setup,
        total: d.duration + d.collectDuration + setup,
      };
    });
    rows.sort((a, b) => b.total - a.total);

    const sum = (pick: (r: Row) => number) => rows.reduce((acc, r) => acc + pick(r), 0);
    const top = Number(process.env.TEST_TIMINGS_TOP ?? 10);
    const title = process.env.TEST_TIMINGS_TITLE ?? 'Test timings';
    const overview =
      `${rows.length} files, ${sum((r) => r.tests)} tests. Sum over the files: ${seconds(sum((r) => r.total))} s, ` +
      `of which tests ${seconds(sum((r) => r.run))} s, loading ${seconds(sum((r) => r.load))} s, ` +
      `setup ${seconds(sum((r) => r.setup))} s. Files that run side by side add up to more than the wall time.`;

    const integration = rows
      .filter((r) => r.file.startsWith('tests/integration/'))
      .sort((a, b) => (a.file < b.file ? -1 : 1));
    const weights = Object.fromEntries(integration.map((r) => [r.file, Math.max(1, Math.round(r.total / 1000))]));
    const md = [
      `### ${title}`,
      '',
      overview,
      '',
      `The ${Math.min(top, rows.length)} slowest files:`,
      '',
      table(rows.slice(0, top)),
      '',
      '<details><summary>All files</summary>',
      '',
      table(rows),
      '',
      '</details>',
      '',
      ...(integration.length > 0
        ? [
            '<details><summary>Seconds per integration file, as in shard-weights.json</summary>',
            '',
            '```json',
            JSON.stringify(weights, null, 2),
            '```',
            '',
            '</details>',
            '',
          ]
        : []),
    ].join('\n');

    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
    // The job summary is not in the API or the log, so the slowest files are in the log too.
    console.log(`\n${title}: ${overview}\nThe ${Math.min(top, rows.length)} slowest files:`);
    for (const r of rows.slice(0, top)) {
      console.log(
        `  ${seconds(r.total).padStart(5)} s  ${r.file}  (tests ${seconds(r.run)}, load ${seconds(r.load)}, setup ${seconds(r.setup)})`,
      );
    }
    if (process.env.TEST_TIMINGS_JSON) writeFileSync(process.env.TEST_TIMINGS_JSON, JSON.stringify(rows, null, 1));
  }
}
