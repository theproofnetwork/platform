import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MySubmissions, type MySubmission } from '@/components/MySubmissions';
import { RunSteps } from '@/app/submissions/[id]/RunSteps';
import type { Entrypoint } from '@/lib/contract';
import { currentStepText, summarize, type RunProgress, type StepRow } from '@/lib/run-progress';

/** A list, a fan-out over it, a fetch of the repositories the list names, and a check. */
const ENTRY = {
  steps: [
    { name: 'list', group: 'prep', inputs: [] },
    { name: 'part', group: 'part', inputs: [], forEach: { list: 'list.items', max: 5, sources: 'deps' } },
    { name: 'judge', group: 'check', inputs: ['part.out'] },
  ],
  fetches: [{ name: 'deps', list: 'list.repos', max: 4 }],
} as unknown as Pick<Entrypoint, 'steps' | 'fetches'>;

const row = (name: string, more: Partial<StepRow> = {}): StepRow => ({
  name,
  end: null,
  job: null,
  lengths: null,
  ...more,
});
const ok = { kind: 'exited', code: 0 };
const brief = (p: RunProgress) => p.steps.map((s) => `${s.name}:${s.status}:${s.done}/${s.total ?? '?'}`);

describe('the progress of a run (#301)', () => {
  it('F-301-AC1: lists the entry point’s steps in order, a fetch after the step that names it', () => {
    expect(brief(summarize(ENTRY, 'running', [row('list', { job: 'queued' })]))).toEqual([
      'list:queued:0/1',
      'deps:waiting:0/1',
      'part:waiting:0/?',
      'judge:waiting:0/1',
    ]);
    expect(brief(summarize(ENTRY, 'running', [row('list', { job: 'leased' })]))[0]).toBe('list:running:0/1');
  });

  it('F-301-AC1: counts a fan-out’s items once its list is there, and a fetch runs without a job', () => {
    const rows = [
      row('list', { end: ok, job: 'done', lengths: { items: 3, repos: 2 } }),
      row('deps'),
      row('part-0', { end: ok, job: 'done' }),
      row('part-1', { job: 'leased' }),
    ];
    expect(brief(summarize(ENTRY, 'running', rows))).toEqual([
      'list:done:1/1',
      'deps:running:0/1',
      'part:running:1/3',
      'judge:waiting:0/1',
    ]);
  });

  it('F-301-AC1: a step that ended badly failed; what the run ended without was skipped; stalled is stalled', () => {
    const failed = [
      row('list', { end: { kind: 'limit' }, job: 'done' }),
      row('deps', { end: { kind: 'exited', code: 1 } }),
    ];
    expect(brief(summarize(ENTRY, 'done', failed))).toEqual([
      'list:failed:1/1',
      'deps:failed:1/1',
      'part:skipped:0/?',
      'judge:skipped:0/1',
    ]);
    // A job still queued when its run ended isn't waiting for anything.
    const ended = [row('list', { end: ok, lengths: { items: 2 } }), row('part-0', { job: 'queued' })];
    expect(brief(summarize(ENTRY, 'done', ended)).slice(2)).toEqual(['part:skipped:0/2', 'judge:skipped:0/1']);
    expect(brief(summarize(ENTRY, 'stalled', [row('list', { job: 'stalled' })]))[0]).toBe('list:stalled:0/1');
  });

  it('F-301-AC1: says in words which step runs, else which waits for a machine, with its place', () => {
    const at = (rows: StepRow[]) => currentStepText(summarize(ENTRY, 'running', rows));
    expect(at([row('list', { job: 'queued' })])).toBe('queued for list, step 1 of 4');
    expect(at([row('list', { end: ok, lengths: { items: 3 } }), row('part-0', { job: 'leased' })])).toBe(
      'running part (0/3), step 3 of 4',
    );
    expect(currentStepText(null)).toBeNull();
    expect(currentStepText(summarize(ENTRY, 'done', [row('list', { end: ok })]))).toBeNull();
  });
});

const base: MySubmission = {
  id: 's1',
  url: 'https://qedmarket.test/submissions/s1',
  challengeId: 'c',
  verifierId: 'v',
  submitter: 'dev',
  locator: { git: { repoUrl: 'https://github.com/dev/proofs', commit: 'a'.repeat(40) }, params: {} },
  snapshot: null,
  sources: null,
  sourceUrl: null,
  status: 'queued',
  reason: null,
  message: null,
  evidenceUrl: null,
  createdAt: '2026-11-28T09:00:00.000Z',
  countsAt: '2026-11-28T09:00:00.000Z',
  decidedAt: null,
  progress: null,
};
const running: RunProgress = {
  steps: [
    { name: 'build', status: 'done', done: 1, total: 1 },
    { name: 'judge', status: 'running', done: 0, total: 1 },
  ],
};
/** Each status cell's link and text. */
const statusCells = (html: string) =>
  [...html.matchAll(/<td class="[^"]*pl-4"><a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a><\/td>/g)].map((m) => [
    m[1],
    m[2].replace(/<[^>]+>/g, ''),
  ]);

describe('a person’s own submissions show their run’s step (#301)', () => {
  it('F-301-AC1: a waiting one says which step runs; without a run it is queued', () => {
    const items: MySubmission[] = [
      { ...base, progress: running },
      { ...base, id: 's2' },
    ];
    const html = renderToStaticMarkup(createElement(MySubmissions, { items }));
    expect(statusCells(html).map(([, text]) => text)).toEqual(['running judge, step 2 of 2', 'queued']);
  });

  it('F-301-AC2: each status links to the submission’s page, decided ones too', () => {
    const items: MySubmission[] = [
      { ...base, progress: running },
      { ...base, id: 's2', status: 'rejected', reason: 'sorry', message: 'no', decidedAt: base.createdAt },
    ];
    const html = renderToStaticMarkup(createElement(MySubmissions, { items }));
    expect(statusCells(html)).toEqual([
      ['/submissions/s1', 'running judge, step 2 of 2'],
      ['/submissions/s2', 'rejected (sorry)'],
    ]);
  });

  it('shows dependency edges, recorded durations and elapsed times in the submission graph', () => {
    const progress = summarize(ENTRY, 'running', [
      row('list', { end: ok, ms: 1750, lengths: { items: 2 } }),
      row('deps', { end: ok }),
      row('part-0', { end: ok, ms: 4000 }),
      row('part-1', { job: 'leased', startedAt: '2026-12-04T15:00:00.000Z' }),
    ]);
    expect(progress.steps.map((step) => [step.name, step.dependsOn])).toEqual([
      ['list', []],
      ['deps', ['list']],
      ['part', ['list', 'deps']],
      ['judge', ['part']],
    ]);
    const now = Date.parse('2026-12-04T15:01:30.000Z');
    const html = renderToStaticMarkup(createElement(RunSteps, { progress, now })).replaceAll('<!-- -->', '');
    const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(html.match(/<path /g)).toHaveLength(4);
    expect(text).toContain('list done 1.8s');
    expect(text).toContain('part running 1 of 2 1m 30s since lease After list, deps');
    expect(text).toContain('judge to come After part');

    const finished = summarize(ENTRY, 'done', [
      row('list', { end: ok, lengths: { items: 2 } }),
      row('part-0', { end: ok, ms: 600 }),
      row('part-1', { end: ok, ms: 1200 }),
    ]);
    expect(finished.steps.find((step) => step.name === 'part')?.durationMs).toBe(1800);
  });
});
