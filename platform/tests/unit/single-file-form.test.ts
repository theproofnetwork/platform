import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CreateVerifier } from '@/lib/create-market';
import { singleFileOptions } from '@/lib/single-file';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => '/create',
}));
const { NewForm } = await import('@/app/create/CreateLive');

const fields = {
  module: { type: 'string' as const, label: 'Module', format: 'lean_module' as const, maxLength: 200, optional: false },
  theorem: { type: 'string' as const, label: 'Theorem', format: 'lean_name' as const, maxLength: 200, optional: false },
};
const verifier = (versions: Record<string, string>): CreateVerifier => ({
  id: 'v',
  slug: 'lean',
  name: 'Lean',
  description: null,
  source: 'required',
  fields,
  checks: true,
  state: 'ready',
  card: {
    slug: 'lean',
    name: 'Lean',
    repoUrl: 'https://github.com/x/y',
    commit: 'c'.repeat(40),
    folder: 'src',
    official: true,
    versions,
  },
  singleFile: singleFileOptions({ source: 'required', fields, versions }),
});
const render = (v: CreateVerifier) =>
  renderToStaticMarkup(createElement(NewForm, { verifiers: [v], disabled: false, signedOut: false }));

describe('the Open-market form (#137)', () => {
  it('offers one Lean file beside a repository where the verifier takes one, the repository first', () => {
    const html = render(verifier({ lean: 'v4.34.0-rc2' }));
    expect(html).toContain('aria-label="Where the statement is"');
    expect(html).toContain('One Lean file');
    expect(html).toContain('Public GitHub repository');
  });

  it('asks for a repository only where it doesn’t', () => {
    const html = render(verifier({}));
    expect(html).not.toContain('One Lean file');
    expect(html).toContain('Public GitHub repository');
  });
});
