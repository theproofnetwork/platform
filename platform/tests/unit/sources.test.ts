import { describe, expect, it } from 'vitest';
import type { Run } from '@/db/verify-schema';
import { Items, Manifest, type StepReport } from '@/lib/contract';
import { plan } from '@/lib/contract/expand';
import { decide, nextGroups } from '@/lib/contract/verdict';
import { archiveKey } from '@/server/compute/archive';

/** Fetches and growing archives in a manifest, and what tells archives apart. */

const sha = (c: string) => c.repeat(64);
const IMAGE = `x/y@sha256:${sha('a')}`;
const small = { cpus: 1, memoryMb: 128, diskMb: 16 };
type Raw = { entrypoints: { verify: Record<string, unknown> & { steps: Record<string, unknown>[] } } };

/** list → (fetch) → dep (a fan-out with archives) → judge. */
function raw(change: (m: Raw) => void = () => {}) {
  const step = (name: string, group: string, inputs: string[], over: object) => ({
    name,
    group,
    image: IMAGE,
    command: ['run'],
    inputs,
    limits: { pids: 8 },
    ...over,
  });
  const json = (name: string) => ({ name, maxBytes: 1000, json: true });
  const m = {
    version: 1,
    name: 'x',
    groups: Object.fromEntries(['a', 'b', 'c', 'd'].map((g) => [g, { min: small, default: small }])),
    entrypoints: {
      verify: {
        inputs: ['submission'],
        fetches: [{ name: 'src', list: 'ask.wanted', max: 3 }],
        evidence: ['plan.items'],
        steps: [
          step('ask', 'a', ['job.submission'], { outputs: [json('wanted')] }),
          step('plan', 'b', ['src.lock', 'src.bundle'], { outputs: [json('items')] }),
          step('dep', 'c', [], {
            outputs: [{ name: 'lib', maxBytes: 1000, grows: true }],
            forEach: { list: 'plan.items', max: 4, sources: 'src' },
          }),
          step('judge', 'd', ['dep.lib', 'src.lock'], { check: true }),
        ],
      },
    },
  };
  change(m as unknown as Raw);
  return Manifest.safeParse(m);
}
const manifest = raw().data!;
const entry = manifest.entrypoints.verify;
const ok = { kind: 'exited', code: 0 } as const;
const made = (step: string, name: string, sha256: string, value?: unknown): StepReport => ({
  step,
  end: ok,
  outputs: [{ name, sha256, bytes: 1, ...(value === undefined ? {} : { value: value as never }) }],
});
const wanted = made('ask', 'wanted', sha('1'), []);
const lock = (trees: string[], bundle = 'e') => [
  made(
    'src',
    'lock',
    sha('2'),
    trees.map((t) => ({ sha256: t, bundleSha256: sha(bundle) })),
  ),
  ...trees.map((_, i) => made(`src-${i}`, 'bundle', sha(bundle))),
];
const items = (value: object[]) => made('plan', 'items', sha('3'), value);
const run = { payload: { manifest, inputs: {}, params: {}, resources: {} } } as unknown as Run;
const keyOf = (name: string, reports: StepReport[], of = entry) => {
  const p = plan(of, reports);
  return archiveKey(
    run,
    p,
    p.steps.find((s) => s.name === name)!,
    reports,
  );
};

describe('a manifest with fetches and archives', () => {
  it.each<[string, (m: Raw) => void]>([
    ['a fetch of an unknown list', (m) => (m.entrypoints.verify.fetches = [{ name: 'src', list: 'x.y', max: 1 }])],
    [
      'a fetch with a step’s name',
      (m) => (m.entrypoints.verify.fetches = [{ name: 'dep', list: 'ask.wanted', max: 1 }]),
    ],
    ['a step called like the source', (m) => (m.entrypoints.verify.steps[0].name = 'source')],
    [
      'sources that aren’t fetched',
      (m) => Object.assign(m.entrypoints.verify.steps[2].forEach as object, { sources: 'ask' }),
    ],
    [
      'a second output beside an archive',
      (m) => (m.entrypoints.verify.steps[2].outputs as object[]).push({ name: 'o', maxBytes: 1 }),
    ],
    [
      'an output of two kinds',
      (m) => Object.assign((m.entrypoints.verify.steps[0].outputs as object[])[0], { tree: true }),
    ],
    ['an archive step that shares its group', (m) => (m.entrypoints.verify.steps[3].group = 'c')],
    ['evidence that is an archive', (m) => (m.entrypoints.verify.evidence = ['dep.lib'])],
    ['evidence that doesn’t exist', (m) => (m.entrypoints.verify.evidence = ['plan.x'])],
    ['a list that reads its own fetch', (m) => (m.entrypoints.verify.steps[0].inputs = ['src.lock'])],
  ])('is refused with %s', (_, change) => {
    expect(raw().success).toBe(true);
    expect(raw(change).success).toBe(false);
  });
});

describe('a fetch', () => {
  it('comes after its list and before what reads it', () => {
    const next = (over: string[], reports: StepReport[]) => nextGroups(plan(entry, reports), reports, over, over);
    expect(next([], [])).toEqual(['a']);
    expect(next(['a'], [wanted])).toEqual(['@src']);
    const got = [wanted, ...lock([sha('4'), sha('5')])];
    expect(next(['a', '@src'], got)).toEqual(['b']);
    expect(plan(entry, got).steps.find((s) => s.name === 'plan')?.inputs).toEqual([
      'src.lock',
      'src-0.bundle',
      'src-1.bundle',
    ]);
  });

  it('ends the run without a verdict on it when it fails', () => {
    const failed: StepReport = {
      step: 'src',
      end: { kind: 'exited', code: 1 },
      outputs: [],
      verdict: { status: 'decline', reason: 'repository_unreachable', message: 'm' },
    };
    const reports = [wanted, failed];
    expect(nextGroups(plan(entry, reports), reports, ['a', '@src'], ['a', '@src'])).toEqual([]);
    expect(decide(plan(entry, reports), reports)).toMatchObject({
      verdict: 'couldnt_finish',
      reason: 'repository_unreachable',
    });
  });

  it('gives an item the repository it names, and refuses one that isn’t there', () => {
    const got = [wanted, ...lock([sha('4'), sha('5')])];
    const p = plan(entry, [...got, items([{ source: 1 }, { source: 0, needs: [0] }])]);
    expect(p.steps.find((s) => s.name === 'dep-1')).toMatchObject({
      inputs: ['dep-0.lib', 'src-0.bundle'],
      names: ['need-0.lib', 'source.bundle'],
    });
    expect(plan(entry, [...got, items([{ source: 2 }])]).error?.reason).toBe('invalid_list');
  });
});

describe('a wanted file', () => {
  const wants = (path: string) => Items.safeParse([{ wants: [path] }]).success;
  it.each(['a', '.lake/build/lib/lean/A/B.olean', 'a.b/..c'])('can be %s', (path) => expect(wants(path)).toBe(true));
  it.each(['', '/a', 'a/', '..', 'a/../b', './a', 'a//b', 'a b', 'ä'])('can’t be %j', (path) =>
    expect(wants(path)).toBe(false),
  );
});

describe('an archive’s key', () => {
  const trees = [sha('4'), sha('5')];
  const base = [wanted, ...lock(trees), items([{ source: 0 }, { source: 1, needs: [0] }])];
  const key = keyOf('dep-1', base);

  it('is there once its inputs are', () => {
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(keyOf('dep-0', base)).not.toBe(key);
    expect(keyOf('judge', base)).toBeNull();
  });

  it('doesn’t depend on places in lists, on copies of a repository, or on how much is wanted', () => {
    const moved = [
      wanted,
      ...lock([sha('9'), ...trees], 'f'),
      items([{ source: 0 }, { source: 1 }, { source: 2, needs: [1], value: 'x', wants: ['a.olean'] }]),
    ];
    expect(keyOf('dep-2', moved)).toBe(key);
  });

  it.each<[string, StepReport[]]>([
    ['its repository', [wanted, ...lock([sha('4'), sha('6')]), base.at(-1)!]],
    ['a repository below it', [wanted, ...lock([sha('6'), sha('5')]), base.at(-1)!]],
    ['what it needs', [...base.slice(0, -1), items([{ source: 0 }, { source: 1 }])]],
    ['its options', [...base.slice(0, -1), items([{ source: 0 }, { source: 1, needs: [0], key: { o: 1 } }])]],
    [
      'the options of one below it',
      [
        ...base.slice(0, -1),
        items([
          { source: 0, key: 1 },
          { source: 1, needs: [0] },
        ]),
      ],
    ],
  ])('depends on %s', (_, reports) => expect(keyOf('dep-1', reports)).not.toBe(key));

  it.each<[string, object]>([
    ['its image', { image: `x/y@sha256:${sha('b')}` }],
    ['its command', { command: ['other'] }],
    ['its time limit', { limits: { pids: 8, seconds: 5 } }],
  ])('depends on %s', (_, over) => {
    const other = { ...entry, steps: entry.steps.map((s) => (s.name === 'dep' ? { ...s, ...over } : s)) };
    expect(keyOf('dep-1', base, other as typeof entry)).not.toBe(key);
  });

  it('doesn’t depend on the order of an option’s members, but on their values', () => {
    const options = (o: object) => keyOf('dep-0', [...base.slice(0, -1), items([{ source: 0, key: o }])]);
    expect(options({ a: 1, b: [2] })).toBe(options({ b: [2], a: 1 }));
    expect(options({ a: 1, b: [2] })).not.toBe(options({ a: 1, b: [3] }));
    expect(options([['a', 1]])).not.toBe(options({ a: 1 }));
  });
});
