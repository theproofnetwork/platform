import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { contractSchemas } from '../../scripts/contract-schemas';
import { Lease, Manifest, Report, type Resources, type StepReport } from '@/lib/contract';
import { decide, nextGroups, problem } from '@/lib/contract/verdict';

const sha = 'a'.repeat(64);
const image = `ghcr.io/x/y@sha256:${sha}`;
const limits = { pids: 100 } as { pids: number; seconds?: number };
const small: Resources = { cpus: 1, memoryMb: 64, diskMb: 1 };
const raw = () => ({
  version: 1,
  name: 'lean',
  groups: { a: { min: small, default: small }, b: { min: small, default: small } } as Record<
    string,
    { min: Resources; default: Resources }
  >,
  entrypoints: {
    verify: {
      inputs: ['submission'],
      steps: [
        {
          name: 'build',
          group: 'a',
          image,
          command: ['build'],
          inputs: ['job.submission'],
          outputs: [{ name: 'export', maxBytes: 100 }],
          limits,
          rejectOnFailure: 'build_failed',
        },
        { name: 'kernel', group: 'b', image, command: ['k'], inputs: ['build.export'], limits, check: true },
        { name: 'nanoda', group: 'b', image, command: ['n'], inputs: ['build.export'], limits, check: true },
      ],
    },
  },
});
type Raw = ReturnType<typeof raw>;
const entry = Manifest.parse(raw()).entrypoints.verify;
const broken = (change: (steps: Raw['entrypoints']['verify']['steps'], m: Raw) => void) => {
  const m = raw();
  change(m.entrypoints.verify.steps, m);
  return Manifest.safeParse(m).success;
};

const exited = (code: number) => ({ kind: 'exited' as const, code });
const build = (over: Partial<StepReport> = {}): StepReport => ({
  step: 'build',
  end: exited(0),
  outputs: [{ name: 'export', sha256: sha, bytes: 5 }],
  ...over,
});
const check = (step: string, status: 'accept' | 'reject' | 'decline' | 'fault', over: Partial<StepReport> = {}) => ({
  step,
  end: exited(0),
  outputs: [],
  verdict: { status, reason: `${step}_${status}`, message: '' },
  ...over,
});
const good = [build(), check('kernel', 'accept'), check('nanoda', 'accept')];
const groupOf = (step: string) => entry.steps.find((s) => s.name === step)?.group;
/** As the queue does it: group by group, each one's reports checked when they arrive. */
const run = (...steps: StepReport[]) => {
  const earlier: StepReport[] = [];
  const over: string[] = [];
  for (;;) {
    const next = nextGroups(entry, earlier, over, over);
    if (next.length === 0) break;
    for (const g of next) {
      const mine = steps.filter((s) => groupOf(s.step) === g || (groupOf(s.step) === undefined && g === 'a'));
      const why = problem(entry, g, earlier, mine);
      if (why) return { verdict: 'infrastructure', reason: why, message: '' };
      earlier.push(...mine);
      over.push(g);
    }
  }
  // A report of a group that never ran can't be handed in at all.
  if (earlier.length !== steps.length) return { verdict: 'infrastructure', reason: 'never ran', message: '' };
  return decide(entry, earlier);
};

describe('manifest', () => {
  it('accepts a good one', () => expect(broken(() => {})).toBe(true));
  it.each<[string, (s: Raw['entrypoints']['verify']['steps'], m: Raw) => void]>([
    ['an image by tag', (s) => (s[0].image = 'ghcr.io/x/y:latest')],
    ['a step reading a later step', (s) => (s[0].inputs = ['kernel.out'])],
    ['a step reading itself', (s) => (s[0].inputs = ['build.export'])],
    ['an unknown job input', (s) => (s[0].inputs = ['job.other'])],
    ['two steps of one name', (s) => (s[2].name = 'kernel')],
    ['a step called job', (s) => (s[0].name = 'job')],
    ['no check', (s) => s.splice(1)],
    ['no steps', (s) => s.splice(0)],
    ['a path as a name', (s) => (s[0].outputs![0].name = '../x')],
    ['a doubled input', (s) => (s[1].inputs = ['build.export', 'build.export'])],
    ['an unknown field', (s) => Object.assign(s[0], { network: true })],
    ['a check that rejects by failing', (s) => Object.assign(s[1], { rejectOnFailure: 'x' })],
    ['only untrusted checks', (s) => s.forEach((x) => Object.assign(x, { untrusted: true }))],
    ['no command', (s) => (s[0].command = [])],
    ['no processes', (s) => (s[0].limits = { pids: 0 })],
    ['an unknown group', (s) => (s[0].group = 'zz')],
    ['a group named like a property', (s) => (s[0].group = 'constructor')],
    ['a default below the minimum', (_, m) => (m.groups.a.min = { ...small, cpus: 2 })],
    ['no verify', (_, m) => Object.assign(m, { entrypoints: { other: m.entrypoints.verify } })],
    [
      'groups that wait for each other',
      (s) => {
        s[1].group = 'a';
        s[1].inputs = ['mid.o'];
        s.splice(1, 0, {
          ...s[0],
          name: 'mid',
          group: 'b',
          inputs: ['build.export'],
          outputs: [{ name: 'o', maxBytes: 1 }],
        } as never);
      },
    ],
  ])('refuses %s', (_, change) => expect(broken(change)).toBe(false));
});

describe('lease', () => {
  const lease = (url: string) =>
    Lease.safeParse({
      jobId: '7434476e-e70d-4d74-82e0-d2fce96099f0',
      leaseNo: 1,
      token: 't'.repeat(40),
      paidForMs: 120_000,
      resources: small,
      steps: raw().entrypoints.verify.steps,
      params: {},
      inputs: { 'job.submission': { url, sha256: sha } },
      keep: [],
    }).success;
  it('takes https inputs only', () => {
    expect(lease('https://r2.example/x')).toBe(true);
    expect(lease('http://r2.example/x')).toBe(false);
    expect(lease('file:///etc/passwd')).toBe(false);
  });
});

describe('verdict', () => {
  it('passes when every step ended well and every check accepts', () =>
    expect(run(...good)).toEqual({ verdict: 'passed', reason: 'ok', message: '' }));

  it('rejects on one rejecting check, whatever the others say', () =>
    expect(run(build(), check('kernel', 'accept'), check('nanoda', 'reject'))).toMatchObject({
      verdict: 'rejected',
      reason: 'nanoda_reject',
    }));

  it('rejects a failed build, with the reason the manifest names', () =>
    expect(run(build({ end: exited(1), outputs: [] }))).toMatchObject({ verdict: 'rejected', reason: 'build_failed' }));

  it.each([126, 127, 128, 134, 137, 139, 255])('never rejects a build that ended with %s', (code) =>
    expect(run(build({ end: exited(code), outputs: [] }))).toMatchObject({
      verdict: 'couldnt_finish',
      reason: 'verifier_error',
    }),
  );

  it.each(['decline', 'fault'] as const)("couldn't finish when a check says %s", (status) =>
    expect(run(build(), check('kernel', status), check('nanoda', 'accept'))).toMatchObject({
      verdict: 'couldnt_finish',
      reason: `kernel_${status}`,
    }),
  );

  it.each([
    ['memory', 'out_of_memory'],
    ['disk', 'disk_limit'],
    ['pids', 'pids_limit'],
    ['time', 'timeout'],
    ['output', 'output_limit'],
  ] as const)('never rejects a build that reached its %s limit', (limit, reason) =>
    expect(run(build({ end: { kind: 'limit', limit }, outputs: [] }))).toMatchObject({
      verdict: 'couldnt_finish',
      reason,
    }),
  );

  it('ignores the verdict of a check that then crashed', () => {
    for (const status of ['accept', 'reject'] as const) {
      expect(run(build(), check('kernel', status, { end: exited(1) }), check('nanoda', 'accept'))).toMatchObject({
        verdict: 'couldnt_finish',
        reason: 'verifier_error',
      });
    }
  });

  it("couldn't finish when a check gives no verdict", () =>
    expect(run(build(), check('kernel', 'accept', { verdict: undefined }), check('nanoda', 'accept'))).toMatchObject({
      verdict: 'couldnt_finish',
      reason: 'verifier_error',
    }));

  it("couldn't finish when a build ends well without its output", () =>
    expect(run(build({ outputs: [] }))).toMatchObject({ verdict: 'couldnt_finish', reason: 'verifier_error' }));

  it.each<[string, StepReport[]]>([
    ['nothing', []],
    ['a missing check', good.slice(0, 2)],
    ['a step twice', [...good, good[1]]],
    ['an unknown step', [...good, { ...good[1], step: 'other' }]],
    ['a check without its input', [build({ end: exited(1), outputs: [] }), check('kernel', 'accept')]],
    [
      'an undeclared output',
      [build({ outputs: [...build().outputs, { name: 'x', sha256: sha, bytes: 1 }] }), ...good.slice(1)],
    ],
    [
      'an output that is too large',
      [build({ outputs: [{ name: 'export', sha256: sha, bytes: 101 }] }), ...good.slice(1)],
    ],
    ['a sandbox error', [build({ end: { kind: 'sandbox_error', message: 'no runsc' }, outputs: [] })]],
  ])('is our failure, and no verdict, on a report with %s', (_, steps) =>
    expect(run(...steps).verdict).toBe('infrastructure'),
  );

  it('passes no report but the fully accepting one', () => {
    const end = fc.constantFrom<StepReport['end']>(
      exited(0),
      exited(1),
      { kind: 'limit', limit: 'memory' },
      { kind: 'sandbox_error', message: '' },
    );
    const status = fc.constantFrom('accept', 'reject', 'decline', 'fault', 'none');
    fc.assert(
      fc.property(end, end, end, status, status, fc.boolean(), (e0, e1, e2, s1, s2, output) => {
        const of = (step: string, e: StepReport['end'], s: string) =>
          check(step, 'accept', {
            end: e,
            verdict: s === 'none' ? undefined : { status: s as 'accept', reason: 'r', message: '' },
          });
        const result = run(
          build({ end: e0, outputs: output ? build().outputs : [] }),
          of('kernel', e1, s1),
          of('nanoda', e2, s2),
        );
        const all =
          [e0, e1, e2].every((e) => e.kind === 'exited' && e.code === 0) && s1 === 'accept' && s2 === 'accept';
        expect(result.verdict === 'passed').toBe(all && output);
      }),
      { numRuns: 2000 },
    );
  });
});

describe('published schemas', () => {
  it('accept the examples the executor is tested with', () => {
    const example = (name: string) => JSON.parse(readFileSync(`../contract/examples/${name}.json`, 'utf8'));
    expect(() => Lease.parse(example('lease'))).not.toThrow();
    expect(() => Report.parse(example('report'))).not.toThrow();
  });

  it.each(Object.entries(contractSchemas()))('%s is up to date', (name, text) =>
    expect(readFileSync(`../contract/${name}`, 'utf8')).toBe(text),
  );

  it('accept what the code accepts', () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const schema = (name: string) => ajv.compile(JSON.parse(contractSchemas()[name]));
    expect(schema('manifest.schema.json')(raw())).toBe(true);
    expect(schema('manifest.schema.json')({ ...raw(), extra: 1 })).toBe(false);
    const report = { steps: good };
    expect(Report.safeParse(report).success && schema('report.schema.json')(report)).toBe(true);
  });
});
