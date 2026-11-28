import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cleanVersion, isLeanVerifier, LEAN_VERIFIER_LEAN } from '@/lib/lean-verifier';

describe('I77-AC10: the Lean verifier shows the Lean version it checks with', () => {
  it('copies the Lean version from verifiers/lean/toolchain.lock', () => {
    const lock = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../../verifiers/lean/toolchain.lock', import.meta.url)), 'utf8'),
    );
    expect(LEAN_VERIFIER_LEAN).toBe(lock.lean.version);
  });

  it('knows the Lean verifier by its folder', () => {
    expect(isLeanVerifier({ locator: { folder: 'verifiers/lean-v2' } })).toBe(true);
    expect(isLeanVerifier({ locator: { folder: 'verifiers/coq' } })).toBe(false);
  });

  it('shows only plain version strings', () => {
    expect(cleanVersion('v4.21.0')).toBe('v4.21.0');
    expect(cleanVersion('a b')).toBeNull();
    expect(cleanVersion('<script>')).toBeNull();
  });
});
