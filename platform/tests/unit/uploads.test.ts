/** Uploaded files (#33): the zstd header, the contract's optional file inputs, and what the bucket is asked. */
import { describe, expect, it } from 'vitest';
import { Manifest, withInputs } from '@/lib/contract';
import { Parameters } from '@/lib/contract/parameters';
import { zstdHeader } from '@/lib/zstd';
import { placeUpload, readUpload, removeUpload } from '@/verify-worker/uploads';

const sha = 'a'.repeat(64);
const image = `x/y@sha256:${sha}`;
const step = (name: string, inputs: string[], more: object = {}) => ({
  name,
  group: name,
  image,
  command: ['x'],
  inputs,
  limits: { pids: 10 },
  ...more,
});
const group = { min: { cpus: 1, memoryMb: 64, diskMb: 1 }, default: { cpus: 1, memoryMb: 64, diskMb: 1 } };

/** Builds the submission, then checks it; with an export, also unpacks it and checks that. */
const manifest = (more: object = {}) => ({
  version: 1,
  name: 'm',
  groups: Object.fromEntries(['build', 'check', 'unpack', 'check_upload'].map((g) => [g, group])),
  parameters: { submission: { files: { export: { label: 'Export', maxBytes: 1000, format: 'zstd' } } } },
  entrypoints: {
    verify: {
      inputs: ['submission', 'export'],
      steps: [
        step('build', ['job.submission'], { outputs: [{ name: 'export', maxBytes: 10 }], untrusted: true }),
        step('check', ['build.export'], { check: true }),
        step('unpack', ['job.export'], { outputs: [{ name: 'export', maxBytes: 10 }], check: true }),
        step('check_upload', ['unpack.export'], { check: true }),
      ],
      evidence: ['unpack.export'],
    },
  },
  ...more,
});

function frame(descriptor: number, ...rest: number[]): Uint8Array {
  return Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, descriptor, ...rest, 0, 0, 0, 0, 0, 0, 0, 0]);
}

describe('zstd headers', () => {
  it('reads the window of a frame', () => {
    // Window descriptor 0x58: exponent 11, so 2^21; mantissa 0.
    expect(zstdHeader(frame(0x00, 0x58))).toEqual({ ok: true, windowBytes: 2 ** 21, contentBytes: null });
    // --long=30: exponent 20, 2^30.
    expect(zstdHeader(frame(0x00, 20 << 3))).toMatchObject({ ok: true, windowBytes: 2 ** 30 });
    // Mantissa 7 of 2^31: over the limit, still read.
    expect(zstdHeader(frame(0x00, (21 << 3) | 7))).toMatchObject({ ok: true, windowBytes: 2 ** 31 + 7 * 2 ** 28 });
  });

  it('takes the content size as the window of a single segment', () => {
    // Single segment with a 4-byte content size of 1000.
    expect(zstdHeader(frame(0xa0, 0xe8, 0x03, 0, 0))).toEqual({ ok: true, windowBytes: 1000, contentBytes: 1000 });
    // Single segment with an 8-byte size that is huge: no smaller than it says.
    const huge = zstdHeader(frame(0xe0, 0, 0, 0, 0, 0, 0, 0, 0x7f));
    expect(huge.ok && huge.windowBytes).toBeGreaterThan(2 ** 50);
  });

  it.each([
    ['nothing', new Uint8Array()],
    ['another format', Uint8Array.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0])],
    ['a skippable frame', Uint8Array.from([0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0])],
    ['a dictionary', frame(0x01, 0x58, 1)],
    ['a reserved bit', frame(0x08, 0x58)],
    ['a cut header', Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0xe0, 0])],
  ])('refuses %s', (_, bytes) => expect(zstdHeader(bytes).ok).toBe(false));
});

describe('optional files in a manifest', () => {
  it('are inputs of verify, and leave it a trusted check without them', () => {
    expect(Manifest.safeParse(manifest()).success).toBe(true);
  });

  it('need a trusted check that reads no file', () => {
    const m = manifest();
    m.entrypoints.verify.steps[1] = step('check', ['build.export'], { check: true, untrusted: true });
    const parsed = Manifest.safeParse(m);
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain('reads no uploaded file');
  });

  it('can’t take the name of another input', () => {
    const m = manifest({
      parameters: { submission: { files: { submission: { label: 'S', maxBytes: 1 } } } },
    });
    expect(Manifest.safeParse(m).success).toBe(false);
  });

  it('are limited in size and number', () => {
    expect(
      Parameters.safeParse({ submission: { files: { e: { label: 'E', maxBytes: 5_000_000_001 } } } }).success,
    ).toBe(false);
    const five = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((n) => [n, { label: n, maxBytes: 1 }]));
    expect(Parameters.safeParse({ submission: { files: five } }).success).toBe(false);
  });
});

describe('an entry point without a file', () => {
  const verify = Manifest.parse(manifest()).entrypoints.verify;

  it('is itself with every input', () => expect(withInputs(verify, ['submission', 'export'])).toBe(verify));

  it('leaves out what reads the file, and what reads that', () => {
    const without = withInputs(verify, ['submission']);
    expect(without.inputs).toEqual(['submission']);
    expect(without.steps.map((s) => s.name)).toEqual(['build', 'check']);
    expect(without.evidence).toEqual([]);
  });

  it('leaves out fetches over what was left out, and what reads them', () => {
    const entry = {
      ...verify,
      steps: [
        ...verify.steps,
        {
          ...verify.steps[2],
          name: 'list',
          inputs: ['job.export'],
          outputs: [{ name: 'l', maxBytes: 10, json: true, tree: false, grows: false }],
          check: false,
        },
        { ...verify.steps[3], name: 'use', inputs: ['src.lock'] },
      ],
      fetches: [{ name: 'src', list: 'list.l', max: 1 }],
      results: { r: 'unpack.export' },
    };
    const without = withInputs(entry, ['submission']);
    expect(without.steps.map((s) => s.name)).toEqual(['build', 'check']);
    expect(without.fetches).toEqual([]);
    expect(without.results).toEqual({});
  });
});

describe('the bucket, for uploads', () => {
  const store = {
    endpoint: 'https://acc.r2.cloudflarestorage.com',
    bucket: 'b',
    accessKeyId: 'k',
    secretAccessKey: 's',
  };
  const account = '0b6f5c2e-1d6a-4a43-9b5b-2c1f6a7e9d10';
  const key = `uploads/${account}/${sha}`;

  it('signs a PUT of exactly these bytes, never over another', () => {
    const { url, headers } = placeUpload(store, key, { sha256: sha, bytes: 10 });
    expect(headers).toEqual({
      'content-length': '10',
      'if-none-match': '*',
      'x-amz-checksum-sha256': Buffer.from(sha, 'hex').toString('base64'),
    });
    expect(url).toContain(`/b/${key}?`);
    expect(decodeURIComponent(url)).toContain(
      'X-Amz-SignedHeaders=content-length;host;if-none-match;x-amz-checksum-sha256',
    );
  });

  it('signs nothing but an upload under its own hash', async () => {
    expect(() => placeUpload(store, `snapshots/${sha}.bundle`, { sha256: sha, bytes: 10 })).toThrow();
    expect(() => placeUpload(store, `uploads/${account}/${'b'.repeat(64)}`, { sha256: sha, bytes: 10 })).toThrow();
    expect(() => placeUpload(store, key, { sha256: sha, bytes: 5_000_000_001 })).toThrow();
    await expect(removeUpload(store, `evidence/x/${sha}`)).rejects.toThrow();
  });

  it('reads only a header’s length', async () => {
    const send = (async () => new Response(new Uint8Array(100), { status: 200 })) as typeof fetch;
    expect(await readUpload(store, key, 0, 1000, send)).toBeNull();
    expect((await readUpload(store, key, 0, 18, send))?.length).toBe(18);
  });
});
