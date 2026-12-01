/** Issue #33: uploaded exports, the parts without a database. */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Manifest, VERIFY_EXPORT } from '@/lib/contract';
import { ExportLocator, exportKey, MAX_EXPORT_BYTES } from '@/lib/exports';
import { contentSecurityPolicy } from '@/server/security-headers';
import { exportStored, placeExport } from '@/verify-worker/exports';

const sha = (c: string) => c.repeat(64);
const store = {
  endpoint: 'https://acct.r2.cloudflarestorage.com',
  bucket: 'b',
  accessKeyId: 'AK',
  secretAccessKey: 'SK',
};
const small = { cpus: 1, memoryMb: 128, diskMb: 16 };
const image = `x/y@sha256:${sha('a')}`;
const step = (name: string, inputs: string[], more: object = {}) => ({
  name,
  group: 'g',
  image,
  command: ['x'],
  inputs,
  limits: { pids: 8 },
  ...more,
});
const manifest = (exported: object, results: Record<string, string> = { challenge_export: 'build.o' }) => ({
  version: 1,
  name: 'x',
  groups: { g: { min: small, default: small } },
  entrypoints: {
    check_challenge: {
      inputs: ['challenge'],
      steps: [step('build', ['job.challenge'], { outputs: [{ name: 'o', maxBytes: 10 }] })],
      evidence: ['build.o'],
      results,
    },
    verify: { inputs: ['submission'], steps: [step('judge', ['job.submission'], { check: true })] },
    verify_export: exported,
  },
});
const good = {
  inputs: ['export', 'challenge_export'],
  steps: [step('k', ['job.export', 'job.challenge_export'], { check: true })],
};

describe('verify_export in a manifest (issue #33)', () => {
  it('I33-AC10: gets the uploaded file and what the challenge’s check made', () => {
    expect(Manifest.safeParse(manifest(good)).success).toBe(true);
  });

  it.each<[string, object, Record<string, string>?]>([
    ['an input nothing gives it', { ...good, inputs: ['export', 'submission'] }],
    [
      'no check that runs no submitted code',
      { ...good, steps: [step('k', ['job.export'], { check: true, untrusted: true })] },
    ],
    ['a result of the check with its input’s name', good, { export: 'build.o' }],
  ])('I33-AC10: is refused with %s', (_, exported, results) => {
    expect(Manifest.safeParse(manifest(exported, results)).success).toBe(false);
  });

  it('I33-AC10: the Lean verifier’s manifest has it, with the same checks as verify', () => {
    const script = fileURLToPath(new URL('../../../verifiers/lean-v2/make_manifest.py', import.meta.url));
    const out = execFileSync('python3', [script, `b/b@sha256:${sha('b')}`, `c/c@sha256:${sha('c')}`], {
      encoding: 'utf8',
    });
    const lean = Manifest.parse(JSON.parse(out));
    const entry = lean.entrypoints[VERIFY_EXPORT]!;
    const checks = (name: string) =>
      lean.entrypoints[name]!.steps.filter((s) => s.check && !s.untrusted).map((s) => s.name);
    expect(entry.steps.every((s) => !s.untrusted)).toBe(true);
    expect(checks(VERIFY_EXPORT)).toEqual([
      'unpack',
      ...checks('verify').filter((n) => n !== 'ask' && n !== 'toolchain'),
    ]);
  });
});

describe('the upload (issue #33)', () => {
  const now = new Date('2026-11-29T12:00:00Z');
  const acct = '0b0e1f2a-0000-4000-8000-000000000001';

  it('I33-AC3: is one PUT whose length and sha256 are signed, so the store refuses other bytes', () => {
    const placed = placeExport(store, acct, sha('1'), 1234, now);
    const url = new URL(placed.url);
    expect(url.pathname).toBe(`/b/${exportKey(acct, sha('1'))}`);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;host;x-amz-checksum-sha256');
    expect(placed.headers).toEqual({ 'x-amz-checksum-sha256': Buffer.from(sha('1'), 'hex').toString('base64') });
    expect(placed.method).toBe('PUT');
    // Another hash or size is another signature.
    expect(placeExport(store, acct, sha('2'), 1234, now).url).not.toBe(placed.url);
    expect(placeExport(store, acct, sha('1'), 1235, now).url).not.toBe(placed.url);
  });

  it('I33-AC3: takes no size beyond what the checks can read', () => {
    expect(() => placeExport(store, acct, sha('1'), MAX_EXPORT_BYTES + 1, now)).toThrow();
    expect(() => placeExport(store, acct, sha('1'), 0, now)).toThrow();
    expect(() => exportKey(acct, '../x')).toThrow();
    expect(() => exportKey('../x', sha('1'))).toThrow();
    // Each account's own: a hash alone names no file.
    expect(exportKey(acct, sha('1'))).not.toBe(exportKey('0b0e1f2a-0000-4000-8000-000000000002', sha('1')));
  });

  it('I33-AC6: reads the size and the date of a file the store has, and nothing of one it hasn’t', async () => {
    const answer = (status: number, headers: Record<string, string> = {}) =>
      (async () => new Response(null, { status, headers })) as unknown as typeof fetch;
    const there = await exportStored(
      store,
      acct,
      sha('1'),
      now,
      answer(200, { 'content-length': '77', 'last-modified': now.toUTCString() }),
    );
    expect(there).toEqual({ bytes: 77, uploadedAt: now.toISOString() });
    expect(await exportStored(store, acct, sha('1'), now, answer(404))).toBeNull();
    await expect(exportStored(store, acct, sha('1'), now, answer(500))).rejects.toThrow();
  });

  it('I33-AC9: a source is a plain https link, or none', () => {
    const ok = { export: { sha256: sha('1') }, source: 'https://github.com/me/proof' };
    expect(ExportLocator.safeParse(ok).success).toBe(true);
    expect(ExportLocator.safeParse({ export: { sha256: sha('1') } }).success).toBe(true);
    expect(ExportLocator.safeParse({ ...ok, source: 'javascript:alert(1)' }).success).toBe(false);
    expect(ExportLocator.safeParse({ ...ok, source: 'http://x.org' }).success).toBe(false);
  });

  it('I33-AC3: pages may send uploads to the store, and load nothing from it', () => {
    const csp = contentSecurityPolicy('bm9uY2U=', { uploadUrl: `${store.endpoint}/ignored` });
    const directive = (name: string) => csp.split('; ').find((d) => d.startsWith(`${name} `));
    expect(directive('connect-src')).toBe(`connect-src 'self' ${store.endpoint}`);
    expect(directive('script-src')).not.toContain(store.endpoint);
    expect(contentSecurityPolicy('bm9uY2U=', { uploadUrl: 'http://plain.example' })).not.toContain('plain.example');
  });
});
